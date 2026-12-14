import { z } from "zod";
import { defineCommand } from "../cli/command.ts";
import { secondsFlag } from "../cli/parse-flag.ts";
import { daemonRequest } from "../daemon/client.ts";

defineCommand({
	name: "eval",
	description: "Evaluate expression",
	notes: [
		"Examples:",
		'  dbg eval "x + 1"',
		'  dbg eval --frame @f1 "this"                in the caller\'s frame',
		'  dbg eval "JSON.stringify(req.body)" --out /tmp/body.json   the whole value (output is otherwise cut at 80 chars)',
		"",
		"Works while the program runs too, in the global scope; only --frame needs a pause.",
		"JS/TS: await and --await work, but promises settle only while the program runs: paused, you get a value that had",
		'settled already, else an explanation. In ES modules require is undefined: use process.getBuiltinModule("node:fs").',
	],
	category: "inspection",
	positional: { kind: "joined", name: "expression", required: true },
	flags: z.object({
		frame: z.string().optional().meta({ description: "Stack frame ref (@fN)" }),
		timeout: secondsFlag("Seconds before the evaluation is given up"),
		silent: z.boolean().optional().meta({ description: "Suppress output" }),
		"side-effect-free": z.boolean().optional().meta({ description: "Abort if side effects" }),
		await: z.boolean().optional().meta({ description: "Await promise result" }),
		out: z.string().optional().meta({
			description: "Write the whole value to this file (strings as is, objects as JSON)",
		}),
	}),
	handler: async (ctx) => {
		const expression = ctx.positional;

		const data = await daemonRequest(ctx.global.session, "eval", {
			expression,
			frame: ctx.flags.frame,
			throwOnSideEffect: ctx.flags["side-effect-free"] || undefined,
			timeout: ctx.flags.timeout === undefined ? undefined : ctx.flags.timeout * 1000,
			awaitPromise: ctx.flags.await || undefined,
			full: ctx.flags.out ? true : undefined,
		});
		if (!data) return 1;

		const { text, ...shown } = data;
		const out = ctx.flags.out;
		if (out) await Bun.write(out, text ?? "");

		if (ctx.global.json) {
			console.log(JSON.stringify(out ? { ...shown, out } : shown, null, 2));
			return 0;
		}

		if (!ctx.flags.silent) {
			console.log(`${shown.ref}  ${shown.value}`);
			if (out) console.log(`  whole value (${text?.length ?? 0} chars) written to ${out}`);
		}

		return 0;
	},
});
