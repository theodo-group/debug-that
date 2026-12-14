import { z } from "zod";
import { defineCommand } from "../cli/command.ts";
import { daemonRequest } from "../daemon/client.ts";

defineCommand({
	name: "catch",
	description: "Pause on exceptions, or as the program exits",
	notes: [
		"Examples:",
		'  dbg catch uncaught && dbg continue --wait 60    stop where it throws; then dbg state, dbg eval "err.message"',
		"  dbg catch exit && dbg continue --wait 60        JS: pause as the program exits, its state still alive;",
		'                                                  dbg eval "code" is the exit code, dbg continue lets it exit',
		"",
		'catch exit installs a process.on("exit") listener in the program. none clears both.',
	],
	category: "breakpoints",
	positional: {
		kind: "enum",
		values: ["all", "uncaught", "caught", "none", "exit"],
		default: "all",
		description: "Exception pause mode; exit also pauses as the program exits, none stops both",
	},
	flags: z.object({}),
	handler: async (ctx) => {
		const mode = ctx.positional;

		const data = await daemonRequest(ctx.global.session, "catch", { mode });
		if (!data) return 1;

		if (ctx.global.json) {
			console.log(JSON.stringify({ mode }, null, 2));
		} else {
			console.log(
				mode === "exit"
					? "Pausing as the program exits, with its state alive (eval code for the exit code; not on kill signals)"
					: `Exception pause mode: ${mode}`,
			);
		}

		return 0;
	},
});
