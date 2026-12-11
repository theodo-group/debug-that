import { readlinkSync } from "node:fs";
import * as net from "node:net";
import { basename } from "node:path";
import { UserError } from "../util/user-error.ts";

/**
 * What `dbg attach <target>` can name, on every runtime:
 *
 *   pid:<n>            a running process, started without any debug flag
 *   <port>, host:port  a debug server that listens already (an inspector,
 *                      debugpy, a JVM's JDWP)
 *   ws://...           an inspector's WebSocket
 *   <n>                a port when something listens there, else a pid
 *
 * and how the runtime is told when --runtime does not: a process is debugged
 * as what it runs.
 *
 * The guess about a bare number is made here, once. A session is handed
 * `pid:<n>` or an address, never a number to interpret.
 */
export async function resolveAttach(
	target: string,
	runtime: string | undefined,
): Promise<{ target: string; runtime: string | undefined }> {
	if (/^\d+$/.test(target)) {
		const number = Number(target);
		const isPort = number > 0 && number <= MAX_PORT && (await listens(number));
		if (!isPort && commandOf(number) !== null) target = `${PID_PREFIX}${number}`;
	}
	const pid = pidOf(target);
	if (pid === null) return { target, runtime };

	const command = commandOf(pid);
	if (command === null) {
		throw new UserError(`No process ${pid} runs`, "dbg attach <pid|port|ws-url>");
	}
	return { target, runtime: runtime ?? runtimeOfProcess(pid, command) };
}

const PID_PREFIX = "pid:";
const MAX_PORT = 65535;

/** The pid a target names, when it names one */
export function pidOf(target: string): number | null {
	const match = /^pid:(\d+)$/.exec(target);
	return match ? Number(match[1]) : null;
}

/** The executable a process runs; null when there is no such process */
export function commandOf(pid: number): string | null {
	// Linux's `comm` is the main thread's name, and Node.js names its own "MainThread"
	try {
		return readlinkSync(`/proc/${pid}/exe`);
	} catch {
		// No /proc (macOS), or another user's process: ps knows
	}
	const result = Bun.spawnSync(["ps", "-o", "comm=", "-p", String(pid)], { stderr: "ignore" });
	const command = result.stdout.toString().trim();
	return result.exitCode === 0 && command ? command : null;
}

/**
 * The runtime that debugs a process, by its executable. Anything that is
 * not an interpreter dbg knows is a native program, LLDB's to debug.
 */
function runtimeOfProcess(pid: number, command: string): string {
	const name = basename(command).toLowerCase();
	if (/^node(js)?(\.exe)?$/.test(name)) return "node";
	if (/^python[\d.]*$/.test(name)) return "python";
	if (name === "bun") {
		throw new UserError(
			`Process ${pid} runs Bun, which opens its inspector only at its start`,
			`start it with bun --inspect=<port>, then dbg attach ws://localhost:<port>/<path>; or dbg attach ${PID_PREFIX}${pid} --runtime lldb for its native side`,
		);
	}
	if (name === "java") {
		throw new UserError(
			`Process ${pid} is a JVM, which takes a debugger only when started for one`,
			"start it with -agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=5005, then dbg attach 5005 --runtime java",
		);
	}
	return "lldb";
}

/** Whether something accepts connections on that local port */
function listens(port: number): Promise<boolean> {
	return new Promise((resolve) => {
		const socket = net.connect({ host: "127.0.0.1", port });
		const done = (open: boolean) => {
			socket.destroy();
			resolve(open);
		};
		socket.setTimeout(LISTEN_PROBE_MS, () => done(false));
		socket.once("connect", () => done(true));
		socket.once("error", () => done(false));
	});
}

const LISTEN_PROBE_MS = 500;
