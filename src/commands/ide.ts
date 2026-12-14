import { z } from "zod";
import { defineCommand } from "../cli/command.ts";
import { daemonRequest } from "../daemon/client.ts";
import { attachWindow, listWindows, windowFor } from "../ide/windows.ts";

defineCommand({
	name: "ide",
	description: "The human's editor: which windows are open, and bring one into the session",
	usage: "ide [status|attach]",
	notes: [
		"  dbg ide            the editor windows with the debug-that extension: their folders, the sessions",
		"                     they debug, and whether they follow the agent",
		"  dbg ide attach     the window open on the session's folder joins it, with no click from the human",
		"",
		'A window that follows the agent ("Follow agent" in its status bar, on by default) joins by itself a',
		"session started in its folder: dbg ide attach is for when it does not follow, or was disconnected.",
		"The extension comes with dbg install.",
	],
	category: "session",
	noDaemon: true,
	positional: { kind: "enum", values: ["status", "attach"], default: "status" },
	flags: z.object({}),
	handler: async (ctx) => {
		const windows = await listWindows();

		if (ctx.positional === "status") {
			if (ctx.global.json) {
				console.log(JSON.stringify(windows.map(({ socket: _, ...info }) => info)));
				return 0;
			}
			if (windows.length === 0) {
				console.log("No editor window with the debug-that extension is open");
				console.log("  -> Try: dbg install, then open the project in the editor");
				return 0;
			}
			for (const window of windows) {
				const sessions = window.sessions.length > 0 ? window.sessions.join(", ") : "none";
				const follow = window.follow ? "follows the agent" : "does not follow the agent";
				console.log(
					`${window.editor}  ${window.folders.join(", ") || "(no folder)"}  sessions: ${sessions}  ${follow}`,
				);
			}
			return 0;
		}

		const session = ctx.global.session;
		const status = await daemonRequest(session, "status");
		if (!status) return 1;

		const joined = windows.find((window) => window.sessions.includes(session));
		if (joined) {
			console.log(`${joined.editor} is already on session "${session}"`);
			return 0;
		}
		if (status.ideConnected) {
			console.error(`✗ An editor is already attached to session "${session}"`);
			console.error("  -> Try: dbg status");
			return 1;
		}
		if (windows.length === 0) {
			console.error("✗ No editor window with the debug-that extension is open");
			console.error(
				`  -> Try: dbg install, then open ${status.cwd ?? "the project"} in the editor`,
			);
			return 1;
		}
		const window = status.cwd ? windowFor(windows, status.cwd) : null;
		if (!window) {
			console.error(`✗ No editor window is open on ${status.cwd ?? "the session's folder"}`);
			for (const other of windows) {
				console.error(`  ${other.editor}: ${other.folders.join(", ") || "(no folder)"}`);
			}
			console.error("  -> Try: open that folder in the editor, then dbg ide attach");
			return 1;
		}

		try {
			await attachWindow(window, session);
		} catch (e) {
			console.error(
				`✗ ${window.editor} could not join session "${session}": ${(e as Error).message}`,
			);
			console.error("  -> Try: dbg ide, to see the editor windows");
			return 1;
		}
		console.log(`${window.editor} joined session "${session}" (${window.folders.join(", ")})`);
		return 0;
	},
});
