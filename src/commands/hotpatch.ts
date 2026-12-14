import { z } from "zod";
import { defineCommand } from "../cli/command.ts";
import { daemonRequest } from "../daemon/client.ts";

defineCommand({
	name: "hotpatch",
	description: "Live-edit script source",
	usage: "hotpatch <file> [--dry-run]",
	notes: [
		"JS/TS only. Reads the file from disk: edit the file first, then dbg hotpatch <file>, then dbg continue to verify.",
		"--dry-run says whether the change can be applied, without applying it.",
	],
	category: "mutation",
	positional: { kind: "required", name: "file", description: "File to patch" },
	flags: z.object({
		"dry-run": z.boolean().optional().meta({ description: "Test without applying" }),
	}),
	handler: async (ctx) => {
		const file = ctx.positional;

		// Read the file contents
		let source: string;
		try {
			source = await Bun.file(file).text();
		} catch {
			console.error(`Cannot read file: ${file}`);
			return 1;
		}

		const data = await daemonRequest(ctx.global.session, "hotpatch", {
			file,
			source,
			dryRun: ctx.flags["dry-run"] || false,
		});
		if (!data) return 1;

		if (ctx.global.json) {
			console.log(JSON.stringify(data, null, 2));
			return 0;
		}

		if (data.exceptionDetails) {
			console.error(`hotpatch failed: ${JSON.stringify(data.exceptionDetails)}`);
			return 1;
		}

		const dryRunLabel = ctx.flags["dry-run"] ? " (dry-run)" : "";
		console.log(`hotpatch ${data.status}${dryRunLabel}: ${file}`);

		return 0;
	},
});
