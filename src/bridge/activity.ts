import type { DaemonRequest } from "../protocol/messages.ts";

/** Commands that change the session, or read it in ways worth seeing (eval): the IDE is shown these */
const SHOWN = new Set<DaemonRequest["cmd"]>([
	"launch",
	"attach",
	"continue",
	"step",
	"pause",
	"run-to",
	"break",
	"break-fn",
	"break-rm",
	"break-toggle",
	"logpoint",
	"catch",
	"eval",
	"set",
	"set-return",
	"hotpatch",
	"restart-frame",
	"restart",
	"stop",
]);

/**
 * An agent's command as one line for the IDE's debug console, close to how
 * it was typed (`break app.js:12 if x > 3`); null for the ones not shown.
 */
export function describeCommand(req: DaemonRequest): string | null {
	if (!SHOWN.has(req.cmd)) return null;
	const args: Record<string, unknown> = "args" in req && req.args ? { ...req.args } : {};
	const parts: string[] = [req.cmd];
	if (req.cmd === "step") parts.push(String(args.mode ?? "over"));
	if (Array.isArray(args.command)) parts.push(args.command.join(" "));
	if (typeof args.file === "string" && typeof args.line === "number") {
		parts.push(`${args.file}:${args.line}`);
	}
	for (const key of ["target", "mode", "ref", "name", "frameRef", "expression", "template"]) {
		const value = args[key];
		if (key === "mode" && req.cmd === "step") continue;
		if (typeof value === "string" && value) parts.push(value);
	}
	if (req.cmd === "set" && typeof args.value === "string") parts.push(`= ${args.value}`);
	if (req.cmd === "set-return" && typeof args.value === "string") parts.push(args.value);
	if (typeof args.condition === "string" && args.condition) parts.push(`if ${args.condition}`);
	return parts.join(" ");
}
