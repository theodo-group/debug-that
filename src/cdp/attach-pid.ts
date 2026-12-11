import { basename } from "node:path";
import { INSPECTOR_TIMEOUT_MS, SPAWN_POLL_INTERVAL_MS } from "../constants.ts";
import { UserError } from "../util/user-error.ts";

/**
 * The inspector port of a running Node.js process, started with or without
 * --inspect. This is how a program dbg did not launch is debugged: the child
 * a dev server forks, a worker of a process manager, a server already up.
 *
 * A Node.js process opens its inspector when sent SIGUSR1 (what `node
 * inspect -p <pid>` does). The signal ends any other program, so it is only
 * sent to one that runs node.
 */
export async function inspectorPortOf(pid: number): Promise<number> {
	const command = commandOf(pid);
	if (command === null) {
		throw new UserError(`No process ${pid} runs`, "dbg attach <pid|port|ws-url>");
	}
	const listening = await inspectorAmong(listeningPorts(pid));
	if (listening !== null) return listening;

	if (!/^node(js)?(\.exe)?$/.test(basename(command))) {
		throw new UserError(
			`Process ${pid} (${basename(command)}) has no inspector open, and only Node.js opens one when asked`,
			`dbg attach --runtime lldb ${pid} for its native side, or start it with --inspect`,
		);
	}
	process.kill(pid, "SIGUSR1");

	const deadline = Date.now() + INSPECTOR_TIMEOUT_MS;
	while (Date.now() < deadline) {
		// Node.js opens it on 9229 unless told otherwise; lsof tells which port is this process's
		const port = await inspectorAmong(listeningPorts(pid) ?? [DEFAULT_INSPECTOR_PORT]);
		if (port !== null) return port;
		if (commandOf(pid) === null) {
			throw new UserError(`Process ${pid} ended`, "dbg launch <command>");
		}
		await Bun.sleep(SPAWN_POLL_INTERVAL_MS);
	}
	throw new UserError(
		`Process ${pid} did not open its inspector (another program may hold port ${DEFAULT_INSPECTOR_PORT})`,
		`dbg attach ${DEFAULT_INSPECTOR_PORT} to see what answers there, or start the program with --inspect=0`,
	);
}

const DEFAULT_INSPECTOR_PORT = 9229;

/** The executable a process runs; null when there is no such process */
function commandOf(pid: number): string | null {
	const result = Bun.spawnSync(["ps", "-o", "comm=", "-p", String(pid)], { stderr: "ignore" });
	const command = result.stdout.toString().trim();
	return result.exitCode === 0 && command ? command : null;
}

/** The TCP ports a process listens on; null when that cannot be told here (no lsof) */
function listeningPorts(pid: number): number[] | null {
	if (!Bun.which("lsof")) return null;
	const result = Bun.spawnSync(
		["lsof", "-nP", "-a", "-p", String(pid), "-iTCP", "-sTCP:LISTEN", "-Fn"],
		{ stderr: "ignore" },
	);
	const ports = new Set<number>();
	for (const line of result.stdout.toString().split("\n")) {
		const match = /^n.*:(\d+)$/.exec(line);
		if (match) ports.add(Number(match[1]));
	}
	return [...ports];
}

/** The first of the ports an inspector answers on */
async function inspectorAmong(ports: number[] | null): Promise<number | null> {
	for (const port of ports ?? []) {
		for (const host of ["127.0.0.1", "[::1]"]) {
			try {
				// The list of targets: what an attach by port reads next
				const response = await fetch(`http://${host}:${port}/json`);
				if (response.ok && Array.isArray(await response.json())) return port;
			} catch {
				// Not listening there, or not an inspector
			}
		}
	}
	return null;
}
