import { existsSync, realpathSync } from "node:fs";
import { basename, isAbsolute, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { PauseInfo } from "../session/types.ts";

// What the bridge says differently from the session: DAP's words for the
// same things. Pure, so that each mapping is tested on its own.

/** The DAP `stopped` reason for a session's pause reason */
export function stopReason(reason: string): string {
	if (reason === "step") return "step";
	if (reason === "exception" || reason === "promiseRejection") return "exception";
	if (reason === "pause" || reason === "debugCommand") return "pause";
	if (reason === "entry" || /break on start/i.test(reason)) return "entry";
	if (reason === "exit" || reason.startsWith("exit code")) return "exit";
	if (reason === "function breakpoint") return "function breakpoint";
	// V8's "other" is a breakpoint or a debugger statement; DAP adapters say their own words
	if (reason === "breakpoint" || reason === "other" || reason === "ambiguous") return "breakpoint";
	return reason;
}

/** The line under the pause, as the IDE shows it next to the reason */
export function describePause(info: PauseInfo): string | undefined {
	if (!info.url || info.line === undefined) return undefined;
	return `Paused on ${info.reason} at ${basename(info.url)}:${info.line}`;
}

/**
 * The hit count a DAP hit condition asks for. The session pauses from the
 * Nth hit on, which is "N" or ">=N" (and ">N" one later); anything else
 * (modulo, equality) it cannot do.
 */
export function hitCountOf(condition: string | undefined): number | undefined {
	const text = condition?.trim();
	if (!text) return undefined;
	const match = /^(>=|>)?\s*(\d+)$/.exec(text);
	if (!match?.[2]) {
		throw new Error(`Hit condition "${text}" is not supported: use a count such as 5 or >=5`);
	}
	const count = parseInt(match[2], 10);
	return match[1] === ">" ? count + 1 : count;
}

/**
 * A DAP log message (`x is {x}`) as the template a JS session logs: one
 * template literal, so the line prints as the IDE user wrote it.
 */
export function logMessageToTemplate(message: string): string {
	let out = "";
	let i = 0;
	while (i < message.length) {
		const ch = message[i] as string;
		if (ch === "\\" && (message[i + 1] === "{" || message[i + 1] === "}")) {
			out += message[i + 1];
			i += 2;
			continue;
		}
		if (ch === "{") {
			const end = message.indexOf("}", i + 1);
			if (end > i + 1) {
				out += `\${${message.slice(i + 1, end)}}`;
				i = end + 1;
				continue;
			}
		}
		out += ch === "`" || ch === "\\" || (ch === "$" && message[i + 1] === "{") ? `\\${ch}` : ch;
		i++;
	}
	return `\`${out}\``;
}

/**
 * A session log template as a DAP log message: the reverse of
 * logMessageToTemplate for a single template literal, else the whole
 * template between braces (the expression list it is).
 */
export function templateToLogMessage(template: string): string {
	const literal = /^`((?:[^`\\]|\\.)*)`$/s.exec(template.trim());
	const body = literal?.[1];
	if (body === undefined) return `{${template}}`;
	let out = "";
	let i = 0;
	while (i < body.length) {
		const ch = body[i] as string;
		const next = body[i + 1];
		if (ch === "\\" && next !== undefined) {
			out += next === "{" || next === "}" ? `\\${next}` : next;
			i += 2;
		} else if (ch === "$" && next === "{" && body.indexOf("}", i + 2) !== -1) {
			const end = body.indexOf("}", i + 2);
			out += `{${body.slice(i + 2, end)}}`;
			i = end + 1;
		} else {
			out += ch === "{" || ch === "}" ? `\\${ch}` : ch;
			i++;
		}
	}
	return out;
}

/** A local file path for a session's script URL or path, if it is one */
export function localPath(urlOrPath: string, cwd = process.cwd()): string | null {
	if (!urlOrPath) return null;
	if (urlOrPath.startsWith("file://")) {
		try {
			return fileURLToPath(urlOrPath);
		} catch {
			return null;
		}
	}
	// node:fs, webpack://, fn:name, eval-... are not files
	if (/^[a-z][a-z0-9+.-]*:/i.test(urlOrPath) && !/^[a-z]:[\\/]/i.test(urlOrPath)) return null;
	if (isAbsolute(urlOrPath) && existsSync(urlOrPath)) return urlOrPath;
	// Relative, or absolute from the program's cwd as Bun's maps name files ("/src/app.js")
	const abs = resolve(cwd, urlOrPath.replace(/^\/+/, ""));
	return existsSync(abs) ? abs : null;
}

/**
 * The one candidate path a short name (`app.js`, `src/app.js`) can stand
 * for, as the session itself would match it: by suffix. Null when none or
 * several do.
 */
export function pathBySuffix(shortName: string, candidates: Iterable<string>): string | null {
	const suffix = `/${shortName.replace(/^\.\//, "")}`;
	let found: string | null = null;
	for (const candidate of candidates) {
		if (!candidate.endsWith(suffix) || candidate === found) continue;
		if (found) return null;
		found = candidate;
	}
	return found;
}

/**
 * Paths as the editor names them. A program knows its files by their real
 * path; an editor that opened its folder through a symlink knows them under
 * that folder, and would show a file named otherwise as another file: a
 * second tab, a breakpoint missing from the gutter.
 */
export class EditorPaths {
	/** Each folder the editor has open that is a symlink's name for another: [real, as the editor names it] */
	private readonly renamed: [string, string][] = [];

	constructor(folders: readonly string[] = []) {
		for (const folder of folders) {
			const real = realPath(folder);
			if (real !== folder) this.renamed.push([real, folder]);
		}
	}

	/** The real path of a file the editor names under a folder it reached through a symlink */
	toProgram(path: string): string {
		for (const [folder, named] of this.renamed) {
			if (path === named) return folder;
			if (path.startsWith(named + sep)) return folder + path.slice(named.length);
		}
		return path;
	}

	toEditor(path: string): string {
		if (this.renamed.length === 0) return path;
		const real = realPath(path);
		for (const [folder, named] of this.renamed) {
			if (real === folder) return named;
			if (real.startsWith(folder + sep)) return named + real.slice(folder.length);
		}
		return path;
	}
}

export function realPath(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
}
