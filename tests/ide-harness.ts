import { existsSync } from "node:fs";
import net from "node:net";
import type { DebugProtocol } from "@vscode/debugprotocol";
import { getDapSocketPath, getSocketPath } from "../src/daemon/paths.ts";

/**
 * The two sides of co-debugging, as tests drive them: an agent typing `dbg`
 * commands, and an IDE speaking DAP to the daemon's bridge socket, as VS
 * Code does.
 */

const EVENT_TIMEOUT_MS = 10_000;

/** The agent: the dbg CLI, run as a process, on one session */
export class Agent {
	constructor(readonly session: string) {}

	async run(...args: string[]): Promise<string> {
		const proc = Bun.spawn(["bun", "run", "src/main.ts", "--session", this.session, ...args], {
			stdout: "pipe",
			stderr: "pipe",
		});
		const [out, err, code] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		if (code !== 0) throw new Error(`dbg ${args.join(" ")} failed (${code}): ${err || out}`);
		return out;
	}

	async json<T = Record<string, unknown>>(...args: string[]): Promise<T> {
		return JSON.parse(await this.run("--json", ...args)) as T;
	}

	/** Starts the daemon with nothing to debug yet, as the extension does; resolves once its bridge listens */
	async startDaemon(options: { timeoutSec?: number } = {}): Promise<void> {
		const timeout =
			options.timeoutSec === undefined ? [] : ["--timeout", String(options.timeoutSec)];
		Bun.spawn(["bun", "run", "src/main.ts", "--daemon", this.session, ...timeout], {
			stdio: ["ignore", "ignore", "ignore"],
		}).unref();
		// A socket file is no sign it accepts yet; an answer is. The bridge's socket comes after
		const deadline = Date.now() + EVENT_TIMEOUT_MS;
		while (!(await this.answers()) || !existsSync(getDapSocketPath(this.session))) {
			if (Date.now() > deadline) throw new Error("The daemon did not start");
			await Bun.sleep(25);
		}
	}

	/** Whether the daemon answers, without starting one as a CLI command would */
	private answers(): Promise<boolean> {
		return new Promise((resolve) => {
			const socket = net.connect(getSocketPath(this.session));
			socket.once("connect", () => {
				socket.destroy();
				resolve(true);
			});
			socket.once("error", () => resolve(false));
		});
	}

	/** Ends the daemon, whatever state it is in */
	async stop(): Promise<void> {
		await this.run("stop").catch(() => {});
	}
}

type Message = DebugProtocol.Response | DebugProtocol.Event;

/** The IDE: a DAP client on the bridge socket that keeps every event it got */
export class TestIde {
	readonly events: DebugProtocol.Event[] = [];
	private buffer = Buffer.alloc(0);
	/** Where the events stood when configurationDone was sent */
	private configuredAt = 0;
	private seq = 1;
	private pending = new Map<number, (response: DebugProtocol.Response) => void>();
	private listeners = new Set<(event: DebugProtocol.Event) => void>();
	private closedResolve: () => void = () => {};
	/** Resolves once the bridge closed the connection */
	readonly closed = new Promise<void>((resolve) => {
		this.closedResolve = resolve;
	});

	private constructor(private readonly socket: net.Socket) {
		socket.on("data", (chunk) => this.receive(chunk));
		socket.on("close", () => this.closedResolve());
	}

	/** Connects once the bridge accepts: its socket file is there a moment before it listens */
	static async connect(session: string): Promise<TestIde> {
		const deadline = Date.now() + EVENT_TIMEOUT_MS;
		for (;;) {
			const attempt = await new Promise<TestIde | Error>((resolve) => {
				const socket = net.connect(getDapSocketPath(session));
				socket.once("connect", () => resolve(new TestIde(socket)));
				socket.once("error", resolve);
			});
			if (attempt instanceof TestIde) return attempt;
			if (Date.now() > deadline) throw attempt;
			await Bun.sleep(25);
		}
	}

	/** Sends a request; resolves with the whole response, failed or not */
	request(command: string, args?: unknown): Promise<DebugProtocol.Response> {
		const seq = this.seq++;
		const message: DebugProtocol.Request = { seq, type: "request", command, arguments: args };
		const json = Buffer.from(JSON.stringify(message));
		this.socket.write(Buffer.concat([Buffer.from(`Content-Length: ${json.length}\r\n\r\n`), json]));
		return new Promise((resolve, reject) => {
			const timer = setTimeout(
				() => reject(new Error(`No response to "${command}"`)),
				EVENT_TIMEOUT_MS,
			);
			this.pending.set(seq, (response) => {
				clearTimeout(timer);
				resolve(response);
			});
		});
	}

	/** Sends a request that must succeed; resolves with its body */
	async send<T = Record<string, unknown>>(command: string, args?: unknown): Promise<T> {
		const response = await this.request(command, args);
		if (!response.success) throw new Error(`"${command}" failed: ${response.message}`);
		return response.body as T;
	}

	/** The next event of that name (and matching), from now on: subscribe before acting */
	next<T = Record<string, unknown>>(
		event: string,
		match: (body: T) => boolean = () => true,
	): Promise<T> {
		return new Promise((resolve, reject) => {
			const listener = (e: DebugProtocol.Event) => {
				if (e.event !== event || !match(e.body as T)) return;
				clearTimeout(timer);
				this.listeners.delete(listener);
				resolve(e.body as T);
			};
			const timer = setTimeout(() => {
				this.listeners.delete(listener);
				reject(new Error(`Timed out waiting for "${event}"`));
			}, EVENT_TIMEOUT_MS);
			this.listeners.add(listener);
		});
	}

	/** Resolves once the events received so far satisfy `ready` */
	async until(ready: (events: DebugProtocol.Event[]) => boolean): Promise<void> {
		const deadline = Date.now() + EVENT_TIMEOUT_MS;
		while (!ready(this.events)) {
			if (Date.now() > deadline) throw new Error("Timed out waiting for the IDE's events");
			await Bun.sleep(20);
		}
	}

	/** Events of that name received so far */
	received<T = Record<string, unknown>>(event: string): T[] {
		return this.events.filter((e) => e.event === event).map((e) => e.body as T);
	}

	/**
	 * The start of a debug session as VS Code goes through it: initialize,
	 * attach or launch, the breakpoints it already holds, then
	 * configurationDone. A stop announced then is read with stopAtStart().
	 */
	async start(
		request: "attach" | "launch",
		args: Record<string, unknown> = {},
		breakpoints: Record<string, DebugProtocol.SourceBreakpoint[]> = {},
	): Promise<void> {
		await this.send("initialize", {
			adapterID: "debug-that",
			linesStartAt1: true,
			columnsStartAt1: true,
			pathFormat: "path",
		});
		const initialized = this.next("initialized");
		await this.send(request, args);
		await initialized;
		for (const [path, list] of Object.entries(breakpoints)) {
			await this.send("setBreakpoints", { source: { path }, breakpoints: list });
		}
		this.configuredAt = this.events.length;
		await this.send("configurationDone");
	}

	/** The stop announced once the IDE was configured: where the program waits */
	async stopAtStart(): Promise<StoppedBody> {
		const stops = () => this.events.slice(this.configuredAt).filter((e) => e.event === "stopped");
		await this.until(() => stops().length > 0);
		return stops()[0]?.body as StoppedBody;
	}

	/** The top frame of the current pause */
	async topFrame(): Promise<DebugProtocol.StackFrame> {
		const { stackFrames } = await this.send<{ stackFrames: DebugProtocol.StackFrame[] }>(
			"stackTrace",
			{ threadId: 1 },
		);
		const top = stackFrames[0];
		if (!top) throw new Error("No frames");
		return top;
	}

	/** Every variable in a frame's non-expensive scopes, by name */
	async locals(frameId: number): Promise<Map<string, DebugProtocol.Variable>> {
		const { scopes } = await this.send<{ scopes: DebugProtocol.Scope[] }>("scopes", { frameId });
		const found = new Map<string, DebugProtocol.Variable>();
		for (const scope of scopes) {
			if (scope.expensive) continue;
			const { variables } = await this.send<{ variables: DebugProtocol.Variable[] }>("variables", {
				variablesReference: scope.variablesReference,
			});
			for (const v of variables) if (!found.has(v.name)) found.set(v.name, v);
		}
		return found;
	}

	close(): void {
		this.socket.destroy();
	}

	private receive(chunk: Buffer): void {
		this.buffer = Buffer.concat([this.buffer, chunk]);
		while (true) {
			const headerEnd = this.buffer.indexOf("\r\n\r\n");
			if (headerEnd === -1) return;
			const length = Number(
				/Content-Length:\s*(\d+)/i.exec(this.buffer.subarray(0, headerEnd).toString())?.[1],
			);
			const start = headerEnd + 4;
			if (this.buffer.length < start + length) return;
			const message = JSON.parse(this.buffer.subarray(start, start + length).toString()) as Message;
			this.buffer = this.buffer.subarray(start + length);
			if (message.type === "response") {
				this.pending.get(message.request_seq)?.(message);
				this.pending.delete(message.request_seq);
			} else {
				this.events.push(message);
				for (const listener of [...this.listeners]) listener(message);
			}
		}
	}
}

export type StoppedBody = DebugProtocol.StoppedEvent["body"];
export type BreakpointBody = DebugProtocol.BreakpointEvent["body"];
export type AgentBreakpointBody = {
	reason: "new" | "changed" | "removed";
	breakpoint: {
		id: number;
		path?: string;
		functionName?: string;
		line?: number;
		condition?: string;
		hitCondition?: string;
		logMessage?: string;
		enabled: boolean;
		verified: boolean;
	};
};

export interface BreakLsItem {
	ref: string;
	type: "BP" | "LP";
	url: string;
	line: number;
	condition?: string;
	template?: string;
	disabled?: boolean;
	owner?: "ide";
}

/**
 * A test with an agent session and an IDE on it. The agent launched the
 * program, paused at its first line; the IDE is connected but not started.
 */
export async function withCoDebugging(
	name: string,
	command: string[],
	fn: (agent: Agent, ide: TestIde) => Promise<void>,
	options: { runtime?: string } = {},
): Promise<void> {
	const agent = new Agent(`ide-${name}`);
	await agent.stop();
	const runtime = options.runtime ? ["--runtime", options.runtime] : [];
	await agent.run("launch", "--brk", ...runtime, ...command);
	const ide = await TestIde.connect(agent.session);
	try {
		await fn(agent, ide);
	} finally {
		ide.close();
		await agent.stop();
	}
}
