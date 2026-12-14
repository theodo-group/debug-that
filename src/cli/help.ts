import type { z } from "zod";
import { type Colorizer, colorize } from "../formatter/color.ts";
import { type CommandCategory, commandDefs, type PositionalSpec } from "./command.ts";
import { getMeta, isBooleanSchema } from "./schema-utils.ts";

const CATEGORY_ORDER: { category: CommandCategory; label: string }[] = [
	{ category: "session", label: "Session" },
	{ category: "execution", label: "Execution (returns state automatically)" },
	{ category: "inspection", label: "Inspection" },
	{ category: "breakpoints", label: "Breakpoints" },
	{ category: "mutation", label: "Mutation" },
	{ category: "blackboxing", label: "Blackboxing" },
	{ category: "sourcemaps", label: "Source Maps" },
	{ category: "debug-info", label: "Debug Info (DAP only)" },
	{ category: "setup", label: "Setup" },
	{ category: "diagnostics", label: "Diagnostics" },
];

function positionalUsage(spec: PositionalSpec): string {
	switch (spec.kind) {
		case "none":
			return "";
		case "enum":
			return ` [${spec.values.join("|")}]`;
		case "required":
			return ` <${spec.name}>`;
		case "joined":
			return spec.required ? ` <${spec.name}>` : ` [${spec.name}]`;
		case "variadic":
			return spec.required ? ` <${spec.name}...>` : ` [${spec.name}...]`;
	}
}

/**
 * Generate a compact flag summary line from Zod shape for the main help.
 * e.g. "[--frame @fN] [--silent] [--timeout SECONDS] [--side-effect-free]"
 */
function flagSummary(shape: Record<string, z.ZodType>, usage?: string): string {
	const parts: string[] = [];
	for (const [key, schema] of Object.entries(shape)) {
		// Skip flags already mentioned in the usage string
		if (usage?.includes(`--${key}`)) continue;
		const meta = getMeta(schema);
		if (meta?.short && usage?.includes(`-${meta.short}`)) continue;
		const isBool = isBooleanSchema(schema);
		if (meta?.short) {
			if (isBool) {
				parts.push(`[-${meta.short}|--${key}]`);
			} else {
				parts.push(`[-${meta.short}|--${key} ${flagValueHint(key, meta)}]`);
			}
		} else if (isBool) {
			parts.push(`[--${key}]`);
		} else {
			parts.push(`[--${key} ${flagValueHint(key, meta)}]`);
		}
	}
	return parts.join(" ");
}

/**
 * Generate a short value hint for a non-boolean flag.
 * Uses the meta description to pick a meaningful placeholder.
 */
function flagValueHint(key: string, meta?: { description?: string }): string {
	const desc = meta?.description?.toLowerCase() ?? "";
	// Common patterns — order matters: specific checks before generic ones
	if (desc.includes("seconds")) return "SECONDS";
	if (desc.includes("timeout") || desc.includes("ms")) return "MS";
	if (desc.includes("depth") || desc.includes("characters") || desc.includes("width")) return "N";
	if (desc.includes("lines") || desc.includes("last n") || desc.includes("since")) return "N";
	if (desc.includes("hit count") || desc.includes("max times") || desc.includes("port")) return "N";
	if (desc.includes("frame")) return "@fN";
	if (desc.includes("level")) return "<level>";
	if (desc.includes("domain")) return "<name>";
	if (desc.includes("keyword")) return "<keyword>";
	if (desc.includes("expression") || desc.includes("condition")) return "<expr>";
	if (desc.includes("script id")) return "<id>";
	if (desc.includes("template")) return "<tpl>";
	if (desc.includes("path") || desc.includes("file")) return "<path>";
	if (desc.includes("filter") || desc.includes("pattern")) return "<pattern>";
	// Fallback: use uppercase key
	return key.toUpperCase().replace(/-/g, "_");
}

function flagUsage(shape: Record<string, z.ZodType>): string {
	const parts: string[] = [];
	for (const [key, schema] of Object.entries(shape)) {
		const meta = getMeta(schema);
		const desc = meta?.description ?? "";
		const short = meta?.short ? `-${meta.short}|` : "";
		const isBool = isBooleanSchema(schema);
		if (isBool) {
			parts.push(`  [${short}--${key}]${desc ? `  ${desc}` : ""}`);
		} else {
			parts.push(`  [${short}--${key} <value>]${desc ? `  ${desc}` : ""}`);
		}
	}
	return parts.join("\n");
}

export function generateCommandHelp(name: string): string | null {
	const spec = commandDefs.get(name);
	if (!spec) return null;

	const usage = spec.usage ?? `${spec.name}${positionalUsage(spec.positional)}`;
	let out = `${spec.description}\n\nUsage: dbg ${usage}\n`;

	const shape = spec.flags.shape;
	if (Object.keys(shape).length > 0) {
		out += `\nFlags:\n${flagUsage(shape as Record<string, z.ZodType>)}\n`;
	}
	if (spec.notes && spec.notes.length > 0) {
		out += `\n${spec.notes.join("\n")}\n`;
	}

	return out;
}

/**
 * How to debug with dbg, before the list of commands: `dbg --help` is all an
 * agent reads before it starts, so this is where the method is.
 */
const GUIDE = `dbg — the debug-that CLI: a debugger for AI agents, and the humans working with them

Usage: dbg <command> [options]
       dbg <command> --help           flags, examples and notes of one command

Debug loop:
  dbg launch --brk node app.js        # start paused on the first line (also: bun, tsx, python3,
                                      #   --runtime lldb ./program, --runtime java)
  dbg break src/file.ts:42            # set breakpoints where the bug may be
  dbg continue --wait 30              # run to the next pause or the exit; prints the state
  dbg vars; dbg eval <expr>; dbg props @v1    # look: locals, an expression, inside an object
  dbg step over                       # advance (into, out); prints the new state
  dbg stop                            # end the program and the session

Refs: every output names what it shows. Pass the names back, not long ids.
  @v1..  variables     dbg props @v1; dbg set @v2 true      (new at each pause)
  @f0..  stack frames  dbg eval --frame @f1 "this"          (new at each pause)
  BP#1.. breakpoints, LP#1.. logpoints: dbg break-rm BP#1   (until removed)

Examples:
  dbg launch --brk tsx src/app.ts && dbg break src/app.ts:19 && dbg continue --wait 30
                                      # the session lives in a daemon: chain commands with &&
  dbg break src/api.ts:60 --condition "!user"
  dbg logpoint src/auth.ts:20 '"login:", username' && dbg continue && dbg console
                                      # trace without pausing; read the trace with dbg console
  dbg catch uncaught && dbg continue --wait 60     # stop where it throws
  dbg attach 9229                     # a process started with --inspect; or dbg attach <pid>
  dbg state -c                        # source only (-v locals, -s stack): fewer tokens
  dbg eval "JSON.stringify(req.body)" --out /tmp/body.json    # the whole value, to a file
  dbg hotpatch src/utils.js           # JS/TS: apply the edited file without a restart
  dbg --session api launch node api.js             # several programs: one session each

With a human, in their editor (dbg install adds the extension to VS Code, Cursor, Windsurf):
  dbg launch --brk node app.js        # their editor joins by itself when it is open on this folder
  dbg ide attach                      # bring it in now, when it does not follow; dbg ide lists windows
  dbg status                          # says "IDE: connected" once they are in
  dbg break-ls                        # theirs are marked (set in the IDE): leave them alone
  dbg state                           # they can step too: check where the program is first`;

/**
 * `dbg --help`: the guide, then every command with its flags. The same for a
 * human and for an agent, which runs on from here without another call.
 */
export function generateHelp(options: { color?: boolean } = {}): string {
	const cc = colorize(options.color ?? false);
	const lines: string[] = GUIDE.split("\n").map((line) => paintGuideLine(line, cc));
	lines.push("");

	const usageOf = (cmd: { name: string; usage?: string; positional: PositionalSpec }) =>
		cmd.usage ?? `${cmd.name}${positionalUsage(cmd.positional)}`;
	// Descriptions line up in one column; a usage too long for it pushes its description to the next line
	const column = 36;

	for (const { category, label } of CATEGORY_ORDER) {
		const cmds = [...commandDefs.values()].filter((s) => s.category === category);
		if (cmds.length === 0) continue;
		lines.push(cc(`${label}:`, "bold"));
		for (const cmd of cmds) {
			const usage = usageOf(cmd);
			if (usage.length > column - 2) {
				lines.push(`  ${paintUsage(usage, cc)}`);
				lines.push(`  ${"".padEnd(column)}${cmd.description}`);
			} else {
				lines.push(
					`  ${paintUsage(usage, cc)}${"".padEnd(column - usage.length)}${cmd.description}`,
				);
			}

			// Auto-generate flag summary from Zod schema
			const shape = cmd.flags.shape;
			const keys = Object.keys(shape);
			if (keys.length > 0) {
				const summary = flagSummary(shape as Record<string, z.ZodType>, usage);
				if (summary) {
					lines.push(`    ${cc(summary, "gray")}`);
				}
			}
		}
		lines.push("");
	}

	lines.push(cc("Global flags:", "bold"));
	for (const [flag, description] of GLOBAL_FLAG_HELP) {
		lines.push(`  ${cc(flag.padEnd(column), "cyan")}${description}`);
	}

	return lines.join("\n");
}

const GLOBAL_FLAG_HELP: [string, string][] = [
	["--session NAME", 'Target session (default: "default")'],
	["--json", "JSON output"],
	[
		"--color, --no-color",
		"Colors on or off (default: on in a terminal, off for a pipe or an agent)",
	],
	["--help", "Show this help; after a command, that command's"],
	["--version", "Show version"],
];

/** A line of the guide: its section titles, commands and comments each in their color */
function paintGuideLine(line: string, cc: Colorizer): string {
	if (/^\S.*:$/.test(line) || line.startsWith("Refs:")) {
		const colon = line.indexOf(":");
		return cc(line.slice(0, colon + 1), "bold") + line.slice(colon + 1);
	}
	const comment = line.indexOf("  # ");
	if (comment === -1) return line;
	return line.slice(0, comment) + cc(line.slice(comment), "gray");
}

/** A usage line: the command's name stands out from its arguments */
function paintUsage(usage: string, cc: Colorizer): string {
	const space = usage.indexOf(" ");
	if (space === -1) return cc(usage, "cyan");
	return cc(usage.slice(0, space), "cyan") + usage.slice(space);
}
