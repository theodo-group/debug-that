import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

export function getSocketDir(): string {
	const xdgRuntime = process.env.XDG_RUNTIME_DIR;
	if (xdgRuntime) {
		return join(xdgRuntime, "debug-that");
	}
	const tmpdir = process.env.TMPDIR || "/tmp";
	return join(tmpdir, `debug-that-${process.getuid?.() ?? 0}`);
}

export function getSocketPath(session: string): string {
	return join(getSocketDir(), `${session}.sock`);
}

export function getLockPath(session: string): string {
	return join(getSocketDir(), `${session}.lock`);
}

export function getLogPath(session: string): string {
	return join(getSocketDir(), `${session}.log`);
}

export function ensureSocketDir(): void {
	const dir = getSocketDir();
	if (!existsSync(dir)) {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
	}
}

/** Unix socket on which the daemon speaks DAP to IDE frontends (VS Code). */
export function getDapSocketPath(session: string): string {
	return join(getSocketDir(), `${session}.dap.sock`);
}

/**
 * Where each editor window with the debug-that extension listens, one socket
 * a window: how `dbg ide` finds the windows and asks one to join a session.
 */
export function getIdeSocketDir(): string {
	return join(getSocketDir(), "ide");
}
