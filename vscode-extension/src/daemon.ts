import { spawn } from "node:child_process";
import { existsSync, openSync, readdirSync } from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";

/**
 * The debug-that daemon of a session, seen from the editor: where its
 * sockets are, what it reports, and starting one when none runs. Kept in
 * step with src/daemon/paths.ts in debug-that.
 */

const STATUS_TIMEOUT_MS = 2_000;
const START_TIMEOUT_MS = 10_000;

export interface DaemonStatus {
	session: string;
	state: "idle" | "running" | "paused";
	command?: string;
	pauseInfo?: { reason: string; url?: string; line?: number };
	ideConnected?: boolean;
}

/** Where daemons keep their sockets */
export function socketDir(): string {
	const xdg = process.env.XDG_RUNTIME_DIR;
	if (xdg) return path.join(xdg, "debug-that");
	const tmp = process.env.TMPDIR || "/tmp";
	return path.join(tmp, `debug-that-${process.getuid?.() ?? 0}`);
}

/** The socket an editor speaks DAP on */
export function dapSocketPath(session: string): string {
	return path.join(socketDir(), `${session}.dap.sock`);
}

/** The session's log, for when something goes wrong */
export function logPath(session: string): string {
	return path.join(socketDir(), `${session}.log`);
}

/** The sessions whose daemon listens for an editor */
export function runningSessions(): string[] {
	try {
		return readdirSync(socketDir())
			.filter((name) => name.endsWith(".dap.sock"))
			.map((name) => name.slice(0, -".dap.sock".length))
			.sort();
	} catch {
		return [];
	}
}

/** What the daemon says of its session; null when it does not answer */
export function status(session: string): Promise<DaemonStatus | null> {
	return new Promise((resolve) => {
		const socket = net.connect(path.join(socketDir(), `${session}.sock`));
		let reply = "";
		const done = (value: DaemonStatus | null) => {
			socket.destroy();
			resolve(value);
		};
		socket.setTimeout(STATUS_TIMEOUT_MS, () => done(null));
		socket.on("error", () => done(null));
		socket.on("connect", () => socket.write(`${JSON.stringify({ cmd: "status", args: {} })}\n`));
		socket.on("data", (chunk) => {
			reply += chunk.toString("utf-8");
			const end = reply.indexOf("\n");
			if (end === -1) return;
			try {
				const response = JSON.parse(reply.slice(0, end)) as { ok: boolean; data?: DaemonStatus };
				done(response.ok && response.data ? response.data : null);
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
 * answers (its DAP socket listens by then). Its output goes to the session's
 * log. A socket left by a daemon that died is no sign of the new one.
 */
export async function startDaemon(
	cli: Cli,
	session: string,
	cwd: string | undefined,
): Promise<void> {
	const log = openSync(logPath(session), "a");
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
		while (!(await status(session)) || !existsSync(dapSocketPath(session))) {
			if (Date.now() > deadline) {
				throw new Error(`The debug-that daemon did not start; see ${logPath(session)}`);
			}
			await new Promise((r) => setTimeout(r, 50));
		}
	})();
	await Promise.race([listening, failed]);
}
