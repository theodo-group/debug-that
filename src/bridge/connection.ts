import type { DebugProtocol } from "@vscode/debugprotocol";
import type { Logger } from "../logger/index.ts";
import type { Session } from "../session/session.ts";
import type { PauseInfo } from "../session/types.ts";
import { UserError } from "../util/user-error.ts";
import { BreakpointSync } from "./breakpoints.ts";
import { PauseView } from "./inspection.ts";
import {
	EDITOR_BREAKPOINT_REQUEST,
	type EditorBreakpointArguments,
	EXTENSION_ARGUMENT,
	WORKSPACE_FOLDERS_ARGUMENT,
} from "./protocol.ts";
import { describePause, EditorPaths, stopReason } from "./translate.ts";
import type { DapWire } from "./wire.ts";

/** What the bridge needs of the daemon: its session, and starting or ending a target */
export interface SessionHost {
	/** The daemon's session name, as `dbg --session` takes it */
	readonly name: string;
	/** The session debugging something, or that last did; null before the first launch or attach */
	current(): Session | null;
	/** Resolves with the next session to reach its target, unless the wait is aborted first */
	nextSession(signal: AbortSignal): Promise<Session>;
	launch(command: string[], options: { runtime?: string }): Promise<Session>;
	attach(target: string, options: { runtime?: string }): Promise<Session>;
	/** Ends the target; the daemon stays, for the next one */
	stop(): Promise<void>;
}

/** Launch and attach arguments the bridge understands (see the extension's package.json) */
interface StartArguments {
	/** The program and its arguments, e.g. ["node", "app.js"] */
	command?: string[];
	/** Or a program, run by runtimeExecutable with args */
	program?: string;
	args?: string[];
	runtimeExecutable?: string;
	/** debug-that runtime, when not told by the command: node, bun, python, lldb, java */
	runtime?: string;
	stopOnEntry?: boolean;
	/** Attach: an inspector port or ws:// URL, for a daemon with no target yet */
	target?: string;
	/** Attach: wait for the agent to start a program when none runs yet (default true) */
	waitForSession?: boolean;
	/** Set by the debug-that extension, which takes the agent's breakpoints in full */
	[EXTENSION_ARGUMENT]?: number;
	[WORKSPACE_FOLDERS_ARGUMENT]?: unknown;
}

const THREAD_ID = 1;

/**
 * Requests the IDE makes on its own (a hover, a watch, the stack on every
 * stop) or whose failure it shows where the answer would be. A failure of
 * any other request is the answer to something the user did: it pops up.
 */
const SHOWN_IN_PLACE = new Set([
	"evaluate",
	"variables",
	"scopes",
	"stackTrace",
	"threads",
	"source",
]);

/**
 * One IDE on the bridge. The IDE drives the daemon's session as the agent's
 * CLI does, and sees what happens to it whoever caused it: the agent's
 * steps, breakpoints, evaluations and output.
 */
export class IdeConnection {
	private session: Session | null = null;
	private unsubscribe: Array<() => void> = [];
	private phase: "new" | "configuring" | "live" | "ended" = "new";
	private mode: "launch" | "attach" | null = null;
	private stopOnEntry = true;
	/** The target ended, or was ended for this IDE: nothing of it is left to release */
	private targetGone = false;
	private closing$: Promise<void> | null = null;
	private extension = false;
	private breakpoints: BreakpointSync;
	private paths = new EditorPaths();
	private readonly view = new PauseView(
		() => this.session,
		() => this.paths,
	);
	/** Aborts a wait for the agent's session when the IDE leaves first */
	private readonly closing = new AbortController();

	constructor(
		private readonly wire: DapWire,
		private readonly host: SessionHost,
		private readonly log: Logger<"bridge">,
		/** Requests wait for this: the IDE this one replaces releasing what it set */
		private readonly ready: Promise<void> = Promise.resolve(),
	) {
		this.breakpoints = this.newBreakpointSync();
	}

	get isLive(): boolean {
		return this.phase === "live" && !this.wire.isClosed;
	}

	/** A line in the IDE's debug console, as the agent's commands are shown */
	console(text: string): void {
		if (this.phase === "live") this.send("output", { category: "console", output: `${text}\n` });
	}

	async handle(message: DebugProtocol.ProtocolMessage): Promise<void> {
		if (message.type !== "request") return;
		const request = message as DebugProtocol.Request;
		this.log.trace("request", {
			command: request.command,
			seq: request.seq,
			args: request.arguments,
		});
		try {
			await this.ready;
			const body = await this.dispatch(request);
			this.wire.respond(request, body);
			this.log.trace("response", { command: request.command, seq: request.seq, success: true });
		} catch (err) {
			const text =
				err instanceof UserError
					? `${err.message}. Try: ${err.next}`
					: err instanceof Error
						? err.message
						: String(err);
			this.wire.fail(request, text, !SHOWN_IN_PLACE.has(request.command));
			this.log.debug("response", {
				command: request.command,
				seq: request.seq,
				success: false,
				message: text,
			});
		}
		if (request.command === "launch" || request.command === "attach") {
			if (this.session && this.phase === "configuring") this.send("initialized");
		}
		if (request.command === "disconnect") this.wire.close();
	}

	/** The IDE is gone, or replaced by another: what it set leaves with it. Once, however often called */
	closed(): Promise<void> {
		this.closing$ ??= (async () => {
			this.closing.abort();
			this.phase = "ended";
			this.unbind();
			if (this.session && !this.targetGone) await this.breakpoints.release();
		})().catch((err) => this.log.warn("release.failed", { error: String(err) }));
		return this.closing$;
	}

	/** Ends this IDE's debug session from the bridge's side (another IDE took over, the daemon stops) */
	terminate(): void {
		if (this.phase === "ended") return;
		this.send("terminated");
		this.phase = "ended";
	}

	// ── Requests ────────────────────────────────────────────────────

	private async dispatch(request: DebugProtocol.Request): Promise<unknown> {
		const args = request.arguments ?? {};
		switch (request.command) {
			case "initialize":
				return capabilities();
			case "launch":
				return this.launch(args as StartArguments);
			case "attach":
				return this.attach(args as StartArguments);
			case "configurationDone":
				return this.configurationDone();
			case "setBreakpoints":
				return {
					breakpoints: await this.breakpoints.setSourceBreakpoints(
						args as DebugProtocol.SetBreakpointsArguments,
					),
				};
			case "setFunctionBreakpoints":
				return {
					breakpoints: await this.breakpoints.setFunctionBreakpoints(
						args as DebugProtocol.SetFunctionBreakpointsArguments,
					),
				};
			case EDITOR_BREAKPOINT_REQUEST:
				return this.breakpoints.editorChanged(args as EditorBreakpointArguments);
			case "setExceptionBreakpoints":
				return this.setExceptionBreakpoints(args as DebugProtocol.SetExceptionBreakpointsArguments);
			case "threads":
				return { threads: [{ id: THREAD_ID, name: this.host.name }] };
			case "stackTrace":
				return this.view.stackTrace(args as DebugProtocol.StackTraceArguments);
			case "scopes":
				return this.view.scopes(args as DebugProtocol.ScopesArguments);
			case "variables":
				return this.view.variables(args as DebugProtocol.VariablesArguments);
			case "setVariable":
				return this.view.setVariable(args as DebugProtocol.SetVariableArguments);
			case "evaluate":
				return this.view.evaluate(args as DebugProtocol.EvaluateArguments);
			case "source":
				return this.view.source(args as DebugProtocol.SourceArguments);
			case "continue":
				await this.requireSession().continue({ waitForStop: false });
				return { allThreadsContinued: true };
			case "next":
				await this.requireSession().step("over", { waitForStop: false });
				return;
			case "stepIn":
				await this.requireSession().step("into", { waitForStop: false });
				return;
			case "stepOut":
				await this.requireSession().step("out", { waitForStop: false });
				return;
			case "pause":
				await this.requireSession().pause();
				return;
			case "restart":
				return this.restart();
			case "terminate":
				await this.host.stop();
				return;
			case "disconnect":
				return this.disconnect(args as DebugProtocol.DisconnectArguments);
			default:
				throw new Error(`debug-that does not handle "${request.command}"`);
		}
	}

	private async launch(args: StartArguments): Promise<void> {
		this.mode = "launch";
		this.stopOnEntry = args.stopOnEntry !== false;
		this.useExtension(args);
		// Starts paused whatever stopOnEntry says: the IDE's breakpoints go in
		// before the program's first line runs, and configurationDone resumes
		const session = await this.host.launch(commandOf(args), { runtime: args.runtime });
		if (this.closing.signal.aborted) {
			// Gone while it started: nobody is left to resume the program from its first line
			await this.host.stop();
			throw new Error("The IDE left before the program started");
		}
		this.bind(session);
	}

	private async attach(args: StartArguments): Promise<void> {
		this.mode = "attach";
		this.useExtension(args);
		let session: Session | null = null;
		if (args.target) {
			session = await this.host.attach(args.target, { runtime: args.runtime });
		} else {
			session = this.host.current();
			if (!session || session.getStatus().state === "idle") {
				if (args.waitForSession === false) {
					throw new UserError(
						`Nothing is being debugged in session "${this.host.name}"`,
						`dbg --session ${this.host.name} launch <command>, then attach again`,
					);
				}
				this.send("output", {
					category: "console",
					output: `Waiting for a program in session "${this.host.name}": dbg --session ${this.host.name} launch <command>\n`,
				});
				session = await this.host.nextSession(this.closing.signal);
			}
		}
		if (this.closing.signal.aborted) throw new Error("The IDE left before attaching");
		this.bind(session);
	}

	private async configurationDone(): Promise<void> {
		const session = this.requireSession();
		await this.breakpoints.goLive();
		// Live once configured: a pause from now on is announced, the current one below
		this.phase = "live";
		const status = session.getStatus();
		if (status.state !== "paused") return;
		if (this.mode === "launch" && !this.stopOnEntry) {
			await session.continue({ waitForStop: false });
			return;
		}
		this.announcePause(status.pauseInfo ?? { reason: "entry" });
	}

	private async setExceptionBreakpoints(
		args: DebugProtocol.SetExceptionBreakpointsArguments,
	): Promise<void> {
		// VS Code sends its checkboxes as it starts, all unchecked by default: that
		// is no reason to drop the exception pauses the agent asked for
		if (this.phase !== "live" && args.filters.length === 0) return;
		const filters = new Set(args.filters);
		const mode = filters.has("all") ? "all" : filters.has("uncaught") ? "uncaught" : "none";
		await this.requireSession().setExceptionPause(mode);
	}

	private async restart(): Promise<void> {
		const session = this.requireSession();
		if (!session.features.restart) {
			throw new Error("This runtime cannot restart its program; stop it and launch again");
		}
		// What the IDE launched to run runs again; anything else restarts as it was launched
		await session.restart(this.mode === "launch" && !this.stopOnEntry ? { brk: false } : {});
	}

	private async disconnect(args: DebugProtocol.DisconnectArguments): Promise<void> {
		// A program the IDE launched ends with it, unless it says otherwise. One it
		// attached to is the agent's, and lives on whatever the IDE asks
		const terminate = this.mode === "launch" && args.terminateDebuggee !== false;
		this.closing.abort();
		if (terminate && this.session && this.phase !== "ended") {
			this.phase = "ended";
			this.targetGone = true;
			this.unbind();
			await this.host.stop();
		} else {
			await this.closed();
		}
	}

	// ── Session → IDE ───────────────────────────────────────────────

	private bind(session: Session): void {
		this.unbind();
		this.session = session;
		this.phase = "configuring";
		this.view.reset();
		// What the IDE may offer depends on the runtime, known only now
		this.send("capabilities", {
			capabilities: {
				supportsRestartRequest: session.features.restart,
				supportsLogPoints: session.features.logpoints,
				supportsFunctionBreakpoints: session.features.functionBreakpoints,
			},
		});
		const events = session.events;
		this.unsubscribe = [
			events.on("paused", (info) => {
				this.view.reset();
				if (this.phase === "live") this.announcePause(info);
			}),
			events.on("resumed", () => {
				this.view.reset();
				if (this.phase === "live") {
					this.send("continued", { threadId: THREAD_ID, allThreadsContinued: true });
				}
			}),
			events.on("ended", (ended) => {
				this.view.reset();
				this.targetGone = true;
				if (this.phase === "ended") return;
				this.phase = "ended";
				if (ended.exitCode !== undefined) this.send("exited", { exitCode: ended.exitCode });
				this.send("terminated");
			}),
			events.on("breakpointsChanged", () => this.breakpoints.changed()),
			events.on("sourcesChanged", () => {
				// The editor reads the stack again, and opens what it names now
				this.view.reset();
				if (this.phase === "live") this.send("invalidated", { areas: ["stacks"] });
			}),
			events.on("console", (message) => {
				if (this.phase !== "live") return;
				const toStderr = ["error", "warn", "warning", "assert"].includes(message.level);
				const output = `${message.printed ?? message.text}\n`;
				this.send("output", { category: toStderr ? "stderr" : "stdout", output });
			}),
			events.on("exception", (entry) => {
				if (this.phase !== "live") return;
				this.send("output", { category: "stderr", output: `${entry.description ?? entry.text}\n` });
			}),
		];
	}

	private unbind(): void {
		for (const off of this.unsubscribe) off();
		this.unsubscribe = [];
	}

	private announcePause(info: PauseInfo): void {
		const body: DebugProtocol.StoppedEvent["body"] = {
			reason: stopReason(info.reason),
			threadId: THREAD_ID,
			allThreadsStopped: true,
		};
		const description = describePause(info);
		if (description) body.description = description;
		this.send("stopped", body);
	}

	private useExtension(args: StartArguments): void {
		this.extension = typeof args[EXTENSION_ARGUMENT] === "number";
		const folders = args[WORKSPACE_FOLDERS_ARGUMENT];
		this.paths = new EditorPaths(
			Array.isArray(folders) ? folders.filter((f) => typeof f === "string") : [],
		);
		this.breakpoints = this.newBreakpointSync();
	}

	private newBreakpointSync(): BreakpointSync {
		return new BreakpointSync(() => this.session, {
			extension: this.extension,
			paths: this.paths,
			send: (event, body) => this.send(event, body),
			log: this.log,
		});
	}

	private send(event: string, body?: unknown): void {
		this.log.trace("event", { event, body });
		this.wire.event(event, body);
	}

	private requireSession(): Session {
		if (!this.session) {
			throw new UserError(
				`Nothing is being debugged in session "${this.host.name}"`,
				`dbg --session ${this.host.name} launch <command>`,
			);
		}
		return this.session;
	}
}

function capabilities(): DebugProtocol.Capabilities {
	return {
		supportsConfigurationDoneRequest: true,
		supportsFunctionBreakpoints: true,
		supportsConditionalBreakpoints: true,
		supportsHitConditionalBreakpoints: true,
		supportsLogPoints: true,
		supportsEvaluateForHovers: true,
		supportsSetVariable: true,
		supportsRestartRequest: true,
		supportsTerminateRequest: true,
		supportTerminateDebuggee: true,
		exceptionBreakpointFilters: [
			{ filter: "uncaught", label: "Uncaught Exceptions", default: false },
			{ filter: "all", label: "All Exceptions", default: false },
		],
	};
}

function commandOf(args: StartArguments): string[] {
	if (args.command && args.command.length > 0) return args.command.map(String);
	if (args.program) {
		return [args.runtimeExecutable ?? "node", args.program, ...(args.args ?? []).map(String)];
	}
	throw new Error('A launch needs "command" (e.g. ["node", "app.js"]) or "program"');
}
