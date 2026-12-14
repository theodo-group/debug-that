import { z } from "zod";
import { defineCommand } from "../cli/command.ts";
import { parseFileLine } from "../cli/parse-target.ts";
import { daemonRequest } from "../daemon/client.ts";
import { PENDING_NOTE } from "../formatter/breakpoint.ts";
import { shortPath } from "../formatter/path.ts";
import { requestFunctionBreakpoint } from "./break-fn.ts";

defineCommand({
	name: "logpoint",
	description: "Set logpoint",
	usage: "logpoint <file>:<line> | fn:<function> <tpl>",
	notes: [
		"Examples:",
		"  dbg logpoint src/auth.ts:20 '\"login attempt:\", username'    the arguments of a console.log",
		"  dbg logpoint src/auth.ts:45 '\"auth result:\", result.ok, result'",
		"  dbg logpoint fn:service.ping '\"ping\", label'                 each call of a function",
		"",
		"Logpoints never pause and never print into the program's own output: read them with dbg console.",
	],
	category: "breakpoints",
	positional: { kind: "required", name: "target", description: "file:line" },
	flags: z.object({
		condition: z.string().optional().meta({ description: "Condition expression" }),
		"max-emissions": z.coerce.number().optional().meta({ description: "Max times to emit" }),
	}),
	handler: async (ctx) => {
		const target = ctx.positional;

		if (target.startsWith("fn:")) {
			const template = ctx.raw.positionals[0];
			if (!template) {
				console.error("No log template specified");
				console.error('  -> Try: dbg logpoint fn:fetch "fetch", args[0]');
				return 1;
			}
			return requestFunctionBreakpoint(
				ctx.global.session,
				{ name: target.slice(3), log: template, condition: ctx.flags.condition },
				{ json: ctx.global.json, color: ctx.global.color },
			);
		}

		const parsed = parseFileLine(target);
		if (!parsed) {
			console.error(`Invalid logpoint target: "${target}"`);
			console.error('  -> Try: dbg logpoint src/app.ts:42 "x =", x');
			return 1;
		}
		const { file, line } = parsed;

		// Template is the first positional argument (after the subcommand)
		const template = ctx.raw.positionals[0];
		if (!template) {
			console.error("No log template specified");
			console.error('  -> Try: dbg logpoint src/app.ts:42 "x =", x');
			return 1;
		}

		const data = await daemonRequest(ctx.global.session, "logpoint", {
			file,
			line,
			template,
			condition: ctx.flags.condition,
			maxEmissions: ctx.flags["max-emissions"],
		});
		if (!data) return 1;

		if (ctx.global.json) {
			console.log(JSON.stringify(data, null, 2));
		} else {
			const loc = `${shortPath(data.location.url)}:${data.location.line}`;
			const pending = data.pending ? ` ${PENDING_NOTE}` : "";
			console.log(`${data.ref} set at ${loc} (log: ${template})${pending}`);
		}

		return 0;
	},
});
