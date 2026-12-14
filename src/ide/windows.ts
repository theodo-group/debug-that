import { existsSync, readdirSync, unlinkSync } from "node:fs";
import * as net from "node:net";
import { join } from "node:path";
import {
	folderFit,
	type IdeWindowInfo,
	type IdeWindowRequest,
	type IdeWindowResponse,
} from "../bridge/protocol.ts";
import { IDE_WINDOW_ATTACH_TIMEOUT_MS, IDE_WINDOW_INFO_TIMEOUT_MS } from "../constants.ts";
import { getIdeSocketDir } from "../daemon/paths.ts";

/** An editor window with the debug-that extension, open on this machine */
export interface IdeWindow extends IdeWindowInfo {
	/** Where it listens */
	socket: string;
}

/**
 * The editor windows that answer. A socket nothing listens on is what a
 * window that crashed left behind: removed on the way.
 */
export async function listWindows(): Promise<IdeWindow[]> {
	const dir = getIdeSocketDir();
	if (!existsSync(dir)) return [];
	const sockets = readdirSync(dir)
		.filter((name) => name.endsWith(".sock"))
		.map((name) => join(dir, name));
	const windows = await Promise.all(
		sockets.map(async (socket): Promise<IdeWindow | null> => {
			const response = await ask(socket, { cmd: "info" }, IDE_WINDOW_INFO_TIMEOUT_MS);
			if (response === "nobody") {
				try {
					unlinkSync(socket);
				} catch {
					// Another dbg removed it first
				}
				return null;
			}
			return response?.ok && response.data ? { ...response.data, socket } : null;
		}),
	);
	return windows.filter((w): w is IdeWindow => w !== null);
}

/**
 * The window to show a session in: the one whose folders fit the session's
 * working directory best; null when none has anything to do with it.
 */
export function windowFor(windows: IdeWindow[], cwd: string): IdeWindow | null {
	let best: IdeWindow | null = null;
	let bestFit = 0;
	for (const window of windows) {
		const fit = folderFit(window.folders, cwd);
		if (fit > bestFit) {
			best = window;
			bestFit = fit;
		}
	}
	return best;
}

/** Asks a window to debug a session; resolves once it does, throws with its reason when it cannot */
export async function attachWindow(window: IdeWindow, session: string): Promise<void> {
	const response = await ask(
		window.socket,
		{ cmd: "attach", session },
		IDE_WINDOW_ATTACH_TIMEOUT_MS,
	);
	if (response === "nobody" || response === null) {
		throw new Error(`${window.editor} did not answer`);
	}
	if (!response.ok) throw new Error(response.error);
}

/** One request to a window: its response, null when it says nothing in time, "nobody" when nothing listens */
function ask(
	socket: string,
	request: IdeWindowRequest,
	timeoutMs: number,
): Promise<IdeWindowResponse | null | "nobody"> {
	return new Promise((resolve) => {
		const connection = net.connect(socket);
		let reply = "";
		const done = (value: IdeWindowResponse | null | "nobody") => {
			connection.destroy();
			resolve(value);
		};
		connection.setTimeout(timeoutMs, () => done(null));
		connection.on("error", (error: NodeJS.ErrnoException) =>
			done(error.code === "ECONNREFUSED" || error.code === "ENOENT" ? "nobody" : null),
		);
		connection.on("connect", () => connection.write(`${JSON.stringify(request)}\n`));
		connection.on("data", (chunk) => {
			reply += chunk.toString("utf-8");
			const end = reply.indexOf("\n");
			if (end === -1) return;
			try {
				done(JSON.parse(reply.slice(0, end)) as IdeWindowResponse);
			} catch {
				done(null);
			}
		});
		connection.on("close", () => done(null));
	});
}
