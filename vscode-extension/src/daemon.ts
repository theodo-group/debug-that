import { spawn } from "node:child_process";
import { existsSync, openSync, readdirSync } from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { getDapSocketPath, getLogPath, getSocketDir, getSocketPath } from "../../src/daemon/paths";

export { getDapSocketPath, getLogPath, getSocketDir };

/**
 * The debug-that daemon of a session, seen from the editor: where its
 * sockets are (as the daemon itself places them), what it reports, and
 * starting one when none runs.
 */

const STATUS_TIMEOUT_MS = 2_000;
const START_TIMEOUT_MS = 10_000;
const BRIDGE_GRACE_MS = 1_000;

export interface DaemonStatus {
	session: string;
	state: "idle" | "running" | "paused";
	command?: string;
	pauseInfo?: { reason: string; url?: string; line?: number };
	ideConnected?: boolean;
	/** Where the session was started; absent from a debug-that older than "Follow agent" */
	cwd?: string;
}

/** The sessions whose daemon listens for an editor */
export function runningSessions(): string[] {
	try {
		return readdirSync(getSocketDir())
			.filter((name) => name.endsWith(".dap.sock"))
			.map((name) => name.slice(0, -".dap.sock".length))
			.sort();
	} catch {
		return [];
	}
}

/** What the daemon says of its session; null when it does not answer */
export async function status(session: string): Promise<DaemonStatus | null> {
	return (await ask(session, "status")) as DaemonStatus | null;
}

/**
 * Whether an editor can join the session: its daemon listens for one, none
 * runs, or one runs that never opens the DAP socket, so predates the bridge.
 * A socket left by a daemon that died answers nothing: that is none.
 */
export async function bridgeOf(session: string): Promise<"listening" | "none" | "too-old"> {
	if (!(await status(session))) return "none";
	// A daemon answers the CLI a moment before it listens for an editor
	const deadline = Date.now() + BRIDGE_GRACE_MS;
	while (!existsSync(getDapSocketPath(session))) {
		if (Date.now() > deadline) return "too-old";
		await new Promise((r) => setTimeout(r, 50));
	}
	return "listening";
}

/** What to tell the user of a debug-that that cannot share its session */
export function tooOld(session: string): Error {
	return new Error(
		`The debug-that that runs session "${session}" is too old to share it with VS Code. Update it (npm i -g debug-that@latest) and start the session again.`,
	);
}

/** One command to the session's daemon; its data, or null when it fails or does not answer */
function ask(session: string, cmd: string): Promise<unknown> {
	return new Promise((resolve) => {
		const socket = net.connect(getSocketPath(session));
		let reply = "";
		const done = (value: unknown) => {
			socket.destroy();
			resolve(value);
		};
		socket.setTimeout(STATUS_TIMEOUT_MS, () => done(null));
		socket.on("error", () => done(null));
		socket.on("connect", () => socket.write(`${JSON.stringify({ cmd, args: {} })}\n`));
		socket.on("data", (chunk) => {
			reply += chunk.toString("utf-8");
			const end = reply.indexOf("\n");
			if (end === -1) return;
			try {
				const response = JSON.parse(reply.slice(0, end)) as { ok: boolean; data?: unknown };
				done(response.ok ? (response.data ?? null) : null);
			} catch {
				done(null);
			}
		});
	});
}

/** How to run debug-that: an executable, and arguments before its own */
export interface Cli {
	command: string;
	args: string[];
}

/**
 * The debug-that CLI: the configured one, else `dbg` or `debug-that` found
 * on the PATH, in the workspace's node_modules, or where package managers
 * install them (an editor started from the Dock does not see the shell's PATH).
 */
export function findCli(configured: Cli | null, workspace: string | undefined): Cli | null {
	if (configured?.command) return configured;
	const dirs = [
		...(process.env.PATH ?? "").split(path.delimiter),
		...(workspace ? [path.join(workspace, "node_modules", ".bin")] : []),
		path.join(os.homedir(), ".bun", "bin"),
		path.join(os.homedir(), ".npm-global", "bin"),
		"/opt/homebrew/bin",
		"/usr/local/bin",
	];
	for (const dir of dirs) {
		for (const name of ["dbg", "debug-that"]) {
			const candidate = path.join(dir, name);
			if (dir && existsSync(candidate)) return { command: candidate, args: [] };
		}
	}
	return null;
}

/**
 * Starts the session's daemon, as `dbg launch` would, and resolves once it
 * listens for an editor. Its output goes to the session's log. Fails, and
 * stops the daemon, when the CLI predates the bridge.
 */
export async function startDaemon(
	cli: Cli,
	session: string,
	cwd: string | undefined,
): Promise<void> {
	const log = openSync(getLogPath(session), "a");
	const child = spawn(cli.command, [...cli.args, "--daemon", session], {
		cwd,
		detached: true,
		stdio: ["ignore", log, log],
	});
	const failed = new Promise<never>((_, reject) => {
		child.once("error", (err) => reject(new Error(`Could not run ${cli.command}: ${err.message}`)));
	});
	child.unref();
	const listening = (async () => {
		const deadline = Date.now() + START_TIMEOUT_MS;
		for (;;) {
			const bridge = await bridgeOf(session);
			if (bridge === "listening") return;
			if (bridge === "too-old") {
				// Nothing can join it: do not leave the daemon this started behind
				await ask(session, "stop");
				throw tooOld(session);
			}
			if (Date.now() > deadline) {
				throw new Error(`The debug-that daemon did not start; see ${getLogPath(session)}`);
			}
			await new Promise((r) => setTimeout(r, 50));
		}
	})();
	await Promise.race([listening, failed]);
}
