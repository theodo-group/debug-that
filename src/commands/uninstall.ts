import { existsSync, rmdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import { defineCommand } from "../cli/command.ts";
import { DaemonClient } from "../daemon/client.ts";
import { getManagedAdaptersDir } from "../dap/adapters-dir.ts";
import { uninstallFromEditors } from "../ide/setup.ts";
import { ideTarget, ideTargets } from "../ide/target.ts";

defineCommand({
	name: "uninstall",
	description: "Remove what dbg installed: editor extensions, debug adapters, running sessions",
	usage: "uninstall [editor]",
	notes: [
		"  dbg uninstall          stops every session, removes the extension from every editor and the",
		"                         debug adapters dbg downloaded. Run it before removing the CLI itself:",
		"                         npm uninstall -g debug-that",
		"  dbg uninstall cursor   only the extension of one editor",
	],
	category: "setup",
	noDaemon: true,
	positional: { kind: "joined", name: "editor" },
	flags: z.object({}),
	handler: async (ctx) => {
		const name = ctx.positional || undefined;
		const report = (line: string) => console.log(line);

		if (name) {
			const editor = ideTarget(name);
			if (!editor) {
				console.error(`✗ No editor is named "${name}"`);
				console.error(
					`  Editors: ${ideTargets()
						.map((target) => target.name)
						.join(", ")}`,
				);
				console.error("  -> Try: dbg uninstall, to remove everything dbg installed");
				return 1;
			}
			if (!editor.isPresent()) {
				console.log(`${editor.label}: not on this machine`);
				return 0;
			}
			return (await uninstallFromEditors([editor], report)) ? 0 : 1;
		}

		const stopped = await stopSessions();
		report(`Sessions: ${stopped === 0 ? "none running" : `${stopped} stopped`}`);

		const editors = ideTargets().filter((target) => target.isPresent());
		const allDone = await uninstallFromEditors(editors, report);

		report(`Debug adapters: ${removeAdapters() ? "removed" : "none installed"}`);
		report("To remove the CLI itself: npm uninstall -g debug-that");
		return allDone ? 0 : 1;
	},
});

/** Stops every session that answers; returns how many */
async function stopSessions(): Promise<number> {
	let stopped = 0;
	for (const session of DaemonClient.listSessions()) {
		if (!(await DaemonClient.isAlive(session))) continue;
		try {
			const response = await new DaemonClient(session).request("stop");
			if (response.ok) stopped++;
		} catch {
			// Gone between the question and the request: nothing left to stop
		}
	}
	return stopped;
}

/** Removes the adapters dbg downloaded, and their folder's parent once empty; returns whether there were any */
function removeAdapters(): boolean {
	const dir = getManagedAdaptersDir();
	if (!existsSync(dir)) return false;
	rmSync(dir, { recursive: true, force: true });
	try {
		// ~/.debug-that: only when nothing else is in it
		rmdirSync(dirname(dir));
	} catch {
		// Not empty
	}
	return true;
}
