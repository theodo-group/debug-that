import { z } from "zod";
import { defineCommand } from "../cli/command.ts";
import { secondsFlag } from "../cli/parse-flag.ts";
import { REQUEST_TIMEOUT_MS } from "../constants.ts";
import { daemonRequest } from "../daemon/client.ts";

import { printState } from "./print-state.ts";

defineCommand({
	name: "continue",
	description: "Resume execution",
	notes: [
		"Without --wait: shows a pause that comes within 0.5s, else that the program runs.",
		'With --wait N: waits up to N seconds for the next pause or the program\'s end. "Running (no pause within Ns)" means',
		"it ran out: dbg continue --wait 60 keeps waiting.",
	],
	category: "execution",
	positional: { kind: "none" },
	flags: z.object({
		wait: secondsFlag(
			"Seconds to wait for the next pause or the program's end; while running, just waits",
		),
	}),
	handler: async (ctx) => {
		const waitMs = ctx.flags.wait === undefined ? undefined : ctx.flags.wait * 1000;
		const data = await daemonRequest(
			ctx.global.session,
			"continue",
			{ waitMs },
			waitMs === undefined ? undefined : { timeoutMs: waitMs + REQUEST_TIMEOUT_MS },
		);
		if (!data) return 1;

		if (ctx.global.json) {
			console.log(JSON.stringify(data, null, 2));
		} else {
			printState(data, { color: ctx.global.color, verbose: ctx.global.verbose });
		}

		return 0;
	},
});
