import { existsSync, readdirSync } from "node:fs";
import { z } from "zod";
import { defineCommand } from "../cli/command.ts";
import { getAdapterInstaller, listAdapterNames } from "../dap/adapters/index.ts";
import { getManagedAdaptersDir } from "../dap/adapters-dir.ts";
import { installInEditors } from "../ide/setup.ts";
import { ideTarget, ideTargets } from "../ide/target.ts";

defineCommand({
	name: "install",
	description: "Add the extension to your editors; or one editor, or a debug adapter",
	usage: "install [editor|adapter]",
	notes: [
		"  dbg install            every editor found on this machine gets the debug-that extension,",
		"                         with which a human follows the agent's session",
		"  dbg install cursor     one editor: vscode, cursor, windsurf, vscodium, vscode-insiders",
		"  dbg install java       a debug adapter dbg manages: lldb, java (asked for when first needed)",
		"  dbg install --list     what is installed",
		"",
		"dbg works without any of it. dbg uninstall takes it all away again.",
	],
	category: "setup",
	noDaemon: true,
	positional: { kind: "joined", name: "target" },
	flags: z.object({
		list: z.boolean().optional().meta({ description: "Show what is installed" }),
	}),
	handler: async (ctx) => {
		const name = ctx.positional || undefined;

		if (ctx.flags.list) {
			await list();
			return 0;
		}

		if (!name) {
			const editors = ideTargets().filter((target) => target.isPresent());
			if (editors.length === 0) {
				console.log(`No editor found (looked for ${editorLabels()}). dbg works without one.`);
				return 0;
			}
			const allDone = await installInEditors(editors, (line) => console.log(line));
			if (allDone) {
				console.log(
					"An editor open on a project now joins the debug session an agent starts there.",
				);
			}
			return allDone ? 0 : 1;
		}

		const editor = ideTarget(name);
		if (editor) {
			if (!editor.isPresent()) {
				console.error(`✗ ${editor.label} is not on this machine`);
				console.error("  -> Try: dbg install, for the editors that are");
				return 1;
			}
			return (await installInEditors([editor], (line) => console.log(line))) ? 0 : 1;
		}

		const installer = getAdapterInstaller(name);
		if (installer) {
			try {
				console.log(`Installing ${installer.name}...`);
				await installer.install((msg) => console.log(msg));
				console.log(`${installer.name} installed successfully.`);
				return 0;
			} catch (e) {
				console.error(`✗ Installation failed: ${(e as Error).message}`);
				return 1;
			}
		}

		console.error(`✗ Nothing to install is named "${name}"`);
		console.error(
			`  Editors: ${ideTargets()
				.map((target) => target.name)
				.join(", ")}`,
		);
		console.error(`  Debug adapters: ${listAdapterNames().join(", ")}`);
		console.error("  -> Try: dbg install, for every editor on this machine");
		return 1;
	},
});

function editorLabels(): string {
	return ideTargets()
		.map((target) => target.label)
		.join(", ");
}

async function list(): Promise<void> {
	console.log("Editors:");
	const editors = ideTargets().filter((target) => target.isPresent());
	if (editors.length === 0) console.log("  (none found)");
	for (const editor of editors) {
		const has = await editor.hasExtension().catch(() => false);
		console.log(`  ${editor.name}  ${has ? "extension installed" : "no extension"}`);
	}

	const dir = getManagedAdaptersDir();
	console.log(`Debug adapters (${dir}):`);
	const entries = existsSync(dir) ? readdirSync(dir).sort() : [];
	if (entries.length === 0) console.log("  (none installed)");
	for (const entry of entries) console.log(`  ${entry}`);
}
