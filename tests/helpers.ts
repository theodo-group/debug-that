import { mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CdpSession } from "../src/cdp/session.ts";
import type { Session } from "../src/session/session.ts";

/**
 * Launch a session with --inspect-brk and wait for the initial pause.
 * Also waits for any pending source maps to finish loading.
 */
export async function launchPaused(
	name: string,
	fixture: string,
	runtime = "node",
): Promise<CdpSession> {
	const session = new CdpSession(name);
	await session.launch([runtime, fixture], { brk: true });
	await session.waitForState("paused");
	await session.sourceMapResolver.waitForPendingLoads();
	return session;
}

/**
 * Launch a session, pause at brk, then continue to the `debugger;` statement.
 */
export async function launchAndContinueToDebugger(
	name: string,
	fixture: string,
	runtime = "node",
): Promise<CdpSession> {
	const session = await launchPaused(name, fixture, runtime);
	await session.continue();
	await session.waitForState("paused");
	return session;
}

/**
 * Run a test body with an auto-cleaned-up paused session.
 * Eliminates try/finally boilerplate.
 */
export async function withPausedSession(
	name: string,
	fixture: string,
	fn: (session: CdpSession) => Promise<void>,
	runtime = "node",
): Promise<void> {
	const session = await launchPaused(name, fixture, runtime);
	try {
		await fn(session);
	} finally {
		await session.stop();
	}
}

/**
 * Run a test body with a session paused at the `debugger;` statement.
 */
export async function withDebuggerSession(
	name: string,
	fixture: string,
	fn: (session: CdpSession) => Promise<void>,
): Promise<void> {
	const session = await launchAndContinueToDebugger(name, fixture);
	try {
		await fn(session);
	} finally {
		await session.stop();
	}
}

/**
 * Run a test body with a fresh CdpSession (no launch). Auto-stops.
 */
export async function withSession(
	name: string,
	fn: (session: CdpSession) => Promise<void>,
): Promise<void> {
	const session = new CdpSession(name);
	try {
		await fn(session);
	} finally {
		await session.stop();
	}
}

/**
 * A port for a test to start its program on: free on both loopback
 * addresses, and nobody else's. Not one the system picks: it hands that one
 * out again at once, to the next program started on "any port" (every
 * `launch` here), and the test would attach to that program instead. So the
 * port comes from below the range the system picks from, and is claimed
 * across the test runner's processes. Both addresses, because a port can be
 * held on one only (macOS AirPlay holds 7000 on IPv4), which makes
 * "localhost" ambiguous.
 */
export function freeLoopbackPort(): number {
	for (let attempt = 0; attempt < 200; attempt++) {
		const port = TEST_PORTS.from + Math.floor(Math.random() * (TEST_PORTS.to - TEST_PORTS.from));
		try {
			for (const hostname of ["127.0.0.1", "::1"]) {
				Bun.listen({ hostname, port, socket: { data() {} } }).stop(true);
			}
		} catch {
			continue; // Taken on one of them: try another
		}
		if (claimPort(port)) return port;
	}
	throw new Error("No port is free on both 127.0.0.1 and ::1");
}

/** Below the ports Linux (32768 up) and macOS (49152 up) give to programs that ask for any */
const TEST_PORTS = { from: 20_000, to: 30_000 };

/** How long a claim on a port holds: longer than any test uses one */
const PORT_CLAIM_MS = 60_000;

/** Whether the port is now this caller's: a file only one process can create says so */
function claimPort(port: number): boolean {
	const dir = join(tmpdir(), "dbg-test-ports");
	mkdirSync(dir, { recursive: true });
	const claim = join(dir, String(port));
	try {
		if (Date.now() - statSync(claim).mtimeMs > PORT_CLAIM_MS) rmSync(claim, { force: true });
	} catch {
		// Never claimed
	}
	try {
		writeFileSync(claim, String(process.pid), { flag: "wx" });
		return true;
	} catch {
		return false;
	}
}

/** Whether a connection is taken there, now. An attempt that says neither yes nor no counts as no. */
async function accepts(hostname: string, port: number): Promise<boolean> {
	const attempt = Bun.connect({ hostname, port, socket: { data() {} } }).then(
		(socket) => {
			socket.end();
			return true;
		},
		() => false,
	);
	return Promise.race([attempt, Bun.sleep(500).then(() => false)]);
}

/** Resolves once something listens on the port, e.g. a target's inspector. Polls instead of guessing a delay. */
export async function waitForPort(port: number, timeoutMs = 10_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		// Both loopbacks, by address: inspectors bound to "localhost" may listen on ::1 only
		for (const hostname of ["127.0.0.1", "::1"]) {
			if (await accepts(hostname, port)) return;
		}
		await Bun.sleep(50);
	}
	throw new Error(`Nothing listened on port ${port} within ${timeoutMs}ms`);
}

/** Resolves once a Node.js inspector serves its target list, which is what `attach <port>` reads. */
export async function waitForNodeInspector(port: number, timeoutMs = 10_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const ok = await fetch(`http://127.0.0.1:${port}/json/version`).then(
			(r) => r.ok,
			() => false,
		);
		if (ok) return;
		await Bun.sleep(50);
	}
	throw new Error(`No inspector answered on port ${port} within ${timeoutMs}ms`);
}

/** Resolves once the session's console holds a message containing each text. */
export async function consoleShows(
	session: CdpSession,
	texts: string[],
	timeoutMs = 10_000,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	const missing = () =>
		texts.filter((t) => !session.getConsoleMessages().some((m) => m.text.includes(t)));
	while (missing().length > 0) {
		if (Date.now() > deadline) throw new Error(`Console never showed: ${missing().join(", ")}`);
		await Bun.sleep(20);
	}
}

/** Resolves once no process has the pid: a killed one takes a moment to go. */
export async function processGone(pid: number, timeoutMs = 10_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		try {
			process.kill(pid, 0);
		} catch {
			return;
		}
		if (Date.now() > deadline) throw new Error(`Process ${pid} is still there`);
		await Bun.sleep(20);
	}
}

/** What the two helpers below drive: any session, whatever its protocol */
type Runnable = Pick<Session, "continue" | "step" | "waitUntilStopped">;

/** Longer than any stop takes on a starved machine; a test that reaches it has lost its program */
const STOP_TIMEOUT_MS = 15_000;

/** Continues, and waits for the stop that follows: a pause, or the program's end */
export async function continueToStop(
	session: Runnable,
	timeoutMs = STOP_TIMEOUT_MS,
): Promise<void> {
	await session.continue();
	if (!(await session.waitUntilStopped(timeoutMs))) {
		throw new Error(`The program still runs ${timeoutMs}ms after continue`);
	}
}

/** Steps, and waits for the stop the step ends in */
export async function stepTo(session: Runnable, mode: "over" | "into" | "out"): Promise<void> {
	await session.step(mode);
	if (!(await session.waitUntilStopped(STOP_TIMEOUT_MS))) {
		throw new Error(`The step ${mode} did not stop within ${STOP_TIMEOUT_MS}ms`);
	}
}

/**
 * Continues, and resolves once the program has got far enough for the
 * expression to be true in it: right after continue, none of its code has run.
 */
export async function continueUntil(
	session: Pick<CdpSession, "continue" | "eval">,
	expression: string,
	timeoutMs = STOP_TIMEOUT_MS,
): Promise<void> {
	await session.continue();
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = await session.eval(expression).then(
			(result) => result.value,
			() => undefined, // Not defined yet
		);
		if (value === "true") return;
		if (Date.now() > deadline) throw new Error(`The program never made true: ${expression}`);
		await Bun.sleep(20);
	}
}

/** True once tests/fixtures/js/live-app.js has set its globals up */
export const LIVE_APP_UP = 'typeof service === "object"';
