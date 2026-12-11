import type {
	BreakpointEntry,
	BreakpointMeta,
	LogpointEntry,
	LogpointMeta,
	Owned,
} from "../refs/ref-table.ts";
import type { BreakpointListItem, BreakpointResult } from "../session/session.ts";
import { alreadyAt, NO_SUCH_SCRIPT, STALE_REF, UserError } from "../util/user-error.ts";
import type { BreakpointBehavior, BreakpointTarget, InspectorDialect } from "./dialect.ts";
import type { CdpSession } from "./session.ts";

/** What a stored breakpoint or logpoint does when hit, active or disabled */
export function behaviorOf(
	entry: { type: "BP"; meta: BreakpointMeta } | { type: "LP"; meta: LogpointMeta },
): BreakpointBehavior {
	if (entry.type === "LP") return { condition: entry.meta.condition, log: entry.meta.template };
	return { condition: entry.meta.condition, hitCount: entry.meta.hitCount };
}

export async function setBreakpoint(
	session: CdpSession,
	file: string,
	line: number,
	options?: { condition?: string; hitCount?: number; urlRegex?: string; column?: number } & Owned,
): Promise<BreakpointResult> {
	if (!session.cdp) {
		throw new Error("No active debug session");
	}

	const userColumn = options?.column !== undefined ? options.column - 1 : undefined;

	// Source map translation (source .ts → runtime .js)
	const resolved = !options?.urlRegex
		? session.resolveToRuntime(file, line, userColumn ?? 0)
		: null;
	if (!resolved && !options?.urlRegex) refuseUnmappedSource(session, file, line);
	const actualFile = resolved?.runtime.file ?? file;
	const actualLine = resolved?.runtime.line ?? line;
	const actualColumn =
		resolved && userColumn === undefined
			? await breakableColumnFrom(
					session.dialect,
					resolved.runtime.scriptId,
					actualLine,
					resolved.runtime.column,
				)
			: (resolved?.runtime.column ?? userColumn);

	let url: string | null = null;
	let urlRegex: string | undefined;
	if (options?.urlRegex) {
		urlRegex = options.urlRegex;
	} else {
		url = session.findScriptUrl(actualFile);
	}

	// A script not loaded yet cannot take the breakpoint: V8 would bind a URL
	// breakpoint on raw compiled lines, ignoring source maps (wrong lines in
	// vm.compileFunction contexts such as Jest). It waits instead, and
	// PendingBreakpoints binds it by script id, on the translated line, as the
	// script loads and stops before its first statement.
	if (!url && !resolved?.runtime.scriptId && !urlRegex) {
		const meta: BreakpointMeta = { kind: "file", url: file, line };
		if (options?.column !== undefined) meta.column = options.column;
		if (options?.condition) meta.condition = options.condition;
		if (options?.hitCount) meta.hitCount = options.hitCount;
		if (options?.owner) meta.owner = options.owner;

		refuseWaitingTwice(session, file, line, options?.column);
		const ref = session.refs.addPendingBreakpoint(meta);
		await session.pending.guard();
		return { ref, location: { url: file, line, column: meta.column }, pending: true };
	}

	const r = await session.dialect
		.setBreakpoint(
			breakpointTarget(session, { scriptId: resolved?.runtime.scriptId, url, urlRegex }),
			{
				line: actualLine,
				column: actualColumn,
				condition: options?.condition,
				hitCount: options?.hitCount,
			},
		)
		.catch((err) => {
			throw occupied(session, err, file, line);
		});

	const loc = r.location;
	if (!url) url = session.findScriptUrl(actualFile);

	const sourceUrl = resolved?.source.file ?? url ?? file;
	const sourceLine = resolved?.source.line ?? (loc ? loc.lineNumber + 1 : line);
	// A pinned column is shown where it bound; mapped code shows the column asked for
	const resolvedColumn =
		options?.column === undefined
			? undefined
			: resolved || loc?.columnNumber === undefined
				? options.column
				: loc.columnNumber + 1;

	const meta: BreakpointMeta = { kind: "file", url: sourceUrl, line: sourceLine };
	if (resolved) {
		meta.originalUrl = resolved.source.file;
		meta.originalLine = resolved.source.line;
		meta.generatedUrl = url ?? actualFile;
		meta.generatedLine = loc ? loc.lineNumber + 1 : actualLine;
	}
	if (resolvedColumn !== undefined) {
		meta.column = resolvedColumn;
	}
	if (options?.condition) {
		meta.condition = options.condition;
	}
	if (options?.hitCount) {
		meta.hitCount = options.hitCount;
	}
	if (options?.urlRegex) {
		meta.urlRegex = options.urlRegex;
	}
	if (options?.owner) meta.owner = options.owner;

	const ref = session.refs.addBreakpoint(r.breakpointId, meta);

	const location: { url: string; line: number; column?: number } = {
		url: sourceUrl,
		line: sourceLine,
	};
	if (resolvedColumn !== undefined) {
		location.column = resolvedColumn;
	}

	return { ref, location };
}

export async function removeBreakpoint(session: CdpSession, ref: string): Promise<void> {
	if (!session.cdp) {
		throw new Error("No active debug session");
	}

	// A disabled one is bound to nothing: forgetting it removes it
	if (session.disabledBreakpoints.delete(ref)) return;

	const entry = session.refs.resolve(ref);
	if (!entry) {
		throw new UserError(`Unknown ref: ${ref}`, STALE_REF);
	}

	if (entry.type !== "BP" && entry.type !== "LP") {
		throw new Error(`Ref ${ref} is not a breakpoint or logpoint`);
	}

	if (!entry.pending) await unbind(session, entry);
	session.refs.remove(ref);
	if (entry.pending) await session.pending.guard();
}

export async function removeAllBreakpoints(session: CdpSession): Promise<void> {
	if (!session.cdp) {
		throw new Error("No active debug session");
	}

	for (const entry of session.refs.listBreakpoints({ pending: false })) {
		await unbind(session, entry);
		session.refs.remove(entry.ref);
	}
	// Remove pending breakpoints (local only)
	for (const entry of session.refs.listBreakpoints({ pending: true })) {
		session.refs.remove(entry.ref);
	}
	session.disabledBreakpoints.clear();
	await session.pending.guard();
}

export function listBreakpoints(
	session: CdpSession,
	options?: { pending?: boolean },
): BreakpointListItem[] {
	const items = session.refs.listBreakpoints({ pending: options?.pending }).map((entry) => {
		const item = listItem(entry.ref, entry.type, entry.meta);
		if (entry.pending) item.pending = true;
		const note = functionNote(session, entry);
		if (note) item.note = note;
		return item;
	});
	for (const [ref, disabled] of session.disabledBreakpoints) {
		items.push({ ...listItem(ref, disabled.type, disabled.meta), disabled: true });
	}
	return items;
}

/** A breakpoint as listed. A function one goes by "fn:<label>" at line 0, as the CLI expects. */
function listItem(
	ref: string,
	type: "BP" | "LP",
	meta: BreakpointMeta | LogpointMeta,
): BreakpointListItem {
	const item: BreakpointListItem =
		meta.kind === "file"
			? { ref, type, url: meta.url, line: meta.line }
			: { ref, type, url: `fn:${meta.fn}`, line: 0, fn: meta.fn };
	if (meta.kind === "file") {
		if (meta.column !== undefined) item.column = meta.column;
		if (meta.originalUrl !== undefined) {
			item.originalUrl = meta.originalUrl;
			item.originalLine = meta.originalLine;
		}
	}
	if (meta.owner !== undefined) item.owner = meta.owner;
	if (meta.condition !== undefined) item.condition = meta.condition;
	if ("hitCount" in meta && meta.hitCount !== undefined) item.hitCount = meta.hitCount;
	if ("template" in meta && meta.template !== undefined) item.template = meta.template;
	return item;
}

export async function toggleBreakpoint(
	session: CdpSession,
	ref: string,
): Promise<{ ref: string; state: "enabled" | "disabled" }> {
	if (!session.cdp) {
		throw new Error("No active debug session");
	}

	if (ref === "all") {
		// Toggle all: if any are enabled, disable all; otherwise enable all
		const allActive = session.refs.listBreakpoints();

		if (allActive.length > 0) {
			// Disable bound breakpoints
			for (const entry of session.refs.listBreakpoints({ pending: false })) {
				await unbind(session, entry);
				session.disabledBreakpoints.set(entry.ref, toDisabled(entry, entry.remoteId));
				session.refs.remove(entry.ref);
			}
			// Disable pending breakpoints (just move to disabled map)
			for (const entry of session.refs.listBreakpoints({ pending: true })) {
				session.disabledBreakpoints.set(entry.ref, toDisabled(entry, "", true));
				session.refs.remove(entry.ref);
			}
			await session.pending.guard();
			return { ref: "all", state: "disabled" };
		}
		// Re-enable all disabled breakpoints
		const disabledRefs = [...session.disabledBreakpoints.keys()];
		for (const dRef of disabledRefs) {
			const entry = session.disabledBreakpoints.get(dRef);
			if (!entry) continue;
			await reEnableBreakpoint(session, dRef, entry);
		}
		return { ref: "all", state: "enabled" };
	}

	// Single breakpoint toggle
	// Check if it's currently active
	const activeEntry = session.refs.resolve(ref);
	if (activeEntry && (activeEntry.type === "BP" || activeEntry.type === "LP")) {
		// Disable it
		if (!activeEntry.pending) await unbind(session, activeEntry);
		session.disabledBreakpoints.set(
			ref,
			toDisabled(
				activeEntry,
				activeEntry.pending ? "" : activeEntry.remoteId,
				activeEntry.pending || undefined,
			),
		);
		session.refs.remove(ref);
		if (activeEntry.pending) await session.pending.guard();
		return { ref, state: "disabled" };
	}

	// Check if it's disabled
	const disabledEntry = session.disabledBreakpoints.get(ref);
	if (disabledEntry) {
		await reEnableBreakpoint(session, ref, disabledEntry);
		return { ref, state: "enabled" };
	}

	throw new UserError(`Unknown breakpoint ref: ${ref}`, "dbg break-ls for current refs");
}

async function reEnableBreakpoint(
	session: CdpSession,
	ref: string,
	entry: DisabledBreakpoint,
): Promise<void> {
	if (!session.cdp) return;

	// A file breakpoint comes back as one that waits for its file, and binds
	// at once when the file is loaded: on the line its source map gives, as
	// when it was set. (What the entry shows is the source's file and line.)
	if (entry.wasPending || (entry.meta.kind === "file" && !entry.meta.urlRegex)) {
		if (entry.type === "BP") {
			session.refs.addPendingBreakpoint(entry.meta, ref);
		} else {
			session.refs.addPendingLogpoint(entry.meta, ref);
		}
		session.disabledBreakpoints.delete(ref);
		await session.pending.bindLoaded();
		return;
	}

	const meta = entry.meta;
	if (meta.kind === "function") {
		const id = await session.functionBreakpoints.rebind(meta);
		if (entry.type === "BP") session.refs.addBreakpoint(id, entry.meta, ref);
		else session.refs.addLogpoint(id, entry.meta, ref);
		session.disabledBreakpoints.delete(ref);
		return;
	}

	const r = await session.dialect.setBreakpoint(
		breakpointTarget(session, { url: meta.url, urlRegex: meta.urlRegex }),
		{ line: meta.line, ...behaviorOf(entry) },
	);

	// Re-create the ref entry in the ref table, under the ref it had
	if (entry.type === "BP") {
		session.refs.addBreakpoint(r.breakpointId, entry.meta, ref);
	} else {
		session.refs.addLogpoint(r.breakpointId, entry.meta, ref);
	}

	session.disabledBreakpoints.delete(ref);
}

export async function getBreakableLocations(
	session: CdpSession,
	file: string,
	startLine: number,
	endLine: number,
): Promise<Array<{ line: number; column: number }>> {
	if (!session.cdp) {
		throw new Error("No active debug session");
	}

	const scriptUrl = session.findScriptUrl(file);
	if (!scriptUrl) {
		throw new UserError(`No loaded script matches "${file}"`, NO_SUCH_SCRIPT);
	}

	// Find the scriptId for this URL
	let scriptId: string | undefined;
	for (const [sid, info] of session.scripts) {
		if (info.url === scriptUrl) {
			scriptId = sid;
			break;
		}
	}

	if (!scriptId) {
		throw new Error(`No scriptId found for "${file}"`);
	}

	return session.dialect.getBreakableLocations(scriptId, startLine, endLine);
}

export async function setLogpoint(
	session: CdpSession,
	file: string,
	line: number,
	template: string,
	options?: { condition?: string; maxEmissions?: number } & Owned,
): Promise<BreakpointResult> {
	if (!session.cdp) {
		throw new Error("No active debug session");
	}

	// Source map translation (source .ts → runtime .js)
	const resolved = session.resolveToRuntime(file, line, 0);
	if (!resolved) refuseUnmappedSource(session, file, line);
	const actualFile = resolved?.runtime.file ?? file;
	const actualLine = resolved?.runtime.line ?? line;

	let url: string | null = null;
	url = session.findScriptUrl(actualFile);

	// If the script is not loaded yet, store as a pending logpoint
	// (same rationale as pending breakpoints — V8 URL-regex ignores source maps)
	if (!url && !resolved?.runtime.scriptId) {
		const meta: LogpointMeta = { kind: "file", url: file, line, template };
		if (options?.condition) meta.condition = options.condition;
		if (options?.maxEmissions) meta.maxEmissions = options.maxEmissions;
		if (options?.owner) meta.owner = options.owner;

		refuseWaitingTwice(session, file, line);
		const ref = session.refs.addPendingLogpoint(meta);
		await session.pending.guard();
		return { ref, location: { url: file, line }, pending: true };
	}

	const column = resolved
		? await breakableColumnFrom(
				session.dialect,
				resolved.runtime.scriptId,
				actualLine,
				resolved.runtime.column,
			)
		: undefined;
	const r = await session.dialect
		.setBreakpoint(breakpointTarget(session, { scriptId: resolved?.runtime.scriptId, url }), {
			line: actualLine,
			column,
			condition: options?.condition,
			log: template,
		})
		.catch((err) => {
			throw occupied(session, err, file, line);
		});

	const loc = r.location;
	const sourceUrl = resolved?.source.file ?? url ?? file;
	const sourceLine = resolved?.source.line ?? (loc ? loc.lineNumber + 1 : line);

	const meta: LogpointMeta = { kind: "file", url: sourceUrl, line: sourceLine, template };
	if (options?.condition) {
		meta.condition = options.condition;
	}
	if (options?.maxEmissions) {
		meta.maxEmissions = options.maxEmissions;
	}
	if (options?.owner) meta.owner = options.owner;

	const ref = session.refs.addLogpoint(r.breakpointId, meta);
	return { ref, location: { url: sourceUrl, line: sourceLine } };
}

export async function setExceptionPause(
	session: CdpSession,
	mode: "all" | "uncaught" | "caught" | "none",
): Promise<void> {
	if (!session.cdp) {
		throw new Error("No active debug session");
	}

	// CDP only supports "none", "all", and "uncaught".
	// Map "caught" to "all" since CDP does not have a "caught-only" mode.
	let cdpState: "none" | "all" | "uncaught";
	switch (mode) {
		case "all":
			cdpState = "all";
			break;
		case "uncaught":
			cdpState = "uncaught";
			break;
		case "caught":
			cdpState = "all";
			break;
		case "none":
			cdpState = "none";
			break;
	}

	await session.cdp.send("Debugger.setPauseOnExceptions", { state: cdpState });
}

// ── Across a restart ──────────────────────────────────────────────

/**
 * Before a restart: every bound breakpoint and logpoint waits again, under
 * its ref, for the program's next run. Disabled ones stay as they are.
 */
export function suspendBreakpoints(session: CdpSession): void {
	for (const entry of session.refs.listBreakpoints({ pending: false })) {
		session.refs.unbind(entry.ref);
	}
}

/**
 * Connected, before the program runs: binds what waits and no file's load
 * will bind (function and pattern breakpoints), and guards the files the
 * rest wait for. A function the new run has not defined yet cannot be
 * bound: its breakpoint stays, disabled, for break-toggle once it is.
 */
export async function resumeBreakpoints(session: CdpSession): Promise<void> {
	const waiting = session.refs.listBreakpoints({ pending: true });
	if (waiting.length === 0) return;
	for (const entry of waiting) {
		const meta = entry.meta;
		if (meta.kind === "file" && !meta.urlRegex) continue;
		try {
			if (meta.kind === "function") {
				session.refs.bind(entry.ref, await session.functionBreakpoints.rebind(meta));
			} else {
				const r = await session.dialect.setBreakpoint(
					breakpointTarget(session, { urlRegex: meta.urlRegex }),
					{
						line: meta.line,
						column: meta.column === undefined ? undefined : meta.column - 1,
						...behaviorOf(entry),
					},
				);
				session.refs.bind(entry.ref, r.breakpointId);
			}
		} catch {
			session.disabledBreakpoints.set(entry.ref, toDisabled(entry, ""));
			session.refs.remove(entry.ref);
		}
	}
	await session.pending.guard();
}

// ── Types ─────────────────────────────────────────────────────────

export type DisabledBreakpoint =
	| { breakpointId: string; type: "BP"; meta: BreakpointMeta; wasPending?: boolean }
	| { breakpointId: string; type: "LP"; meta: LogpointMeta; wasPending?: boolean };

/** Construct a DisabledBreakpoint preserving the type/meta correlation. */
function toDisabled(
	entry: BreakpointEntry | LogpointEntry,
	breakpointId: string,
	wasPending?: boolean,
): DisabledBreakpoint {
	if (entry.type === "BP") {
		return { breakpointId, type: "BP", meta: entry.meta, wasPending };
	}
	return { breakpointId, type: "LP", meta: entry.meta, wasPending };
}

/**
 * The compiled column to bind a source-mapped line at, counted from 0. A source
 * line's start translates to a column inside the compiled line; on a minified
 * line that column is what tells the statement apart, so it is kept, snapped
 * forward to the line's first breakable location. Past the last one (the
 * mapping sits on a trailing sub-expression) the column is dropped, so the
 * engine binds on the line instead of nowhere. Unknown locations leave the
 * column as translated.
 */
export async function breakableColumnFrom(
	dialect: InspectorDialect,
	scriptId: string,
	line: number,
	column: number | undefined,
): Promise<number | undefined> {
	if (column === undefined) return undefined;
	const locations = await dialect.getBreakableLocations(scriptId, line, line).catch(() => null);
	if (!locations) return column;
	const onLine = locations.filter((l) => l.line === line);
	if (onLine.length === 0) return column;
	const next = onLine.find((l) => l.column - 1 >= column);
	return next ? next.column - 1 : undefined;
}

/**
 * Picks how a breakpoint binds from what the caller knows. A loaded script wins
 * (V8 then binds by its url, JSC by its id); an explicit pattern wins over both.
 */
/**
 * A source file a map names, on a line the map has no code for or below:
 * the same line number in the compiled script is another place altogether.
 */
function refuseUnmappedSource(session: CdpSession, file: string, line: number): void {
	if (!session.isMappedSource(file)) return;
	throw new UserError(
		`No code at ${file}:${line} or below it, by its source map`,
		`dbg source ${file}:${line} to pick a line with code`,
	);
}

/**
 * The engines take one breakpoint per spot. Refused a second, says which one
 * holds the spot (the agent's own, or one set in the IDE) and how to change it.
 */
function occupied(session: CdpSession, err: unknown, file: string, line: number): unknown {
	if (!(err instanceof Error) || !/already exists/i.test(err.message)) return err;
	const script = session.findScriptUrl(file);
	const holder = session
		.listBreakpoints()
		.find((bp) => bp.line === line && session.findScriptUrl(bp.url) === script);
	if (!holder) {
		return new UserError("A breakpoint is already on that spot", "dbg break-ls to see which");
	}
	return alreadyAt(holder, file, line);
}

/** A breakpoint already waiting for that line of a file not loaded yet: a second would only repeat it */
function refuseWaitingTwice(
	session: CdpSession,
	file: string,
	line: number,
	column?: number,
): void {
	const holder = session.refs
		.listBreakpoints({ pending: true })
		.find(
			(e) =>
				e.meta.kind === "file" &&
				e.meta.url === file &&
				e.meta.line === line &&
				e.meta.column === column,
		);
	if (holder) throw alreadyAt({ ref: holder.ref, owner: holder.meta.owner }, file, line);
}

function breakpointTarget(
	session: CdpSession,
	known: { scriptId?: string; url?: string | null; urlRegex?: string },
): BreakpointTarget {
	if (known.urlRegex) return { kind: "urlRegex", pattern: known.urlRegex };
	const scriptId = known.scriptId ?? (known.url ? session.findScriptIdByUrl(known.url) : undefined);
	if (scriptId) {
		return { kind: "script", scriptId, url: known.url ?? session.scripts.get(scriptId)?.url ?? "" };
	}
	if (known.url) return { kind: "url", url: known.url };
	throw new Error("Breakpoint needs a loaded script, a url, or a url pattern");
}

/** Detaches a bound breakpoint from the target, whichever kind it is. */
async function unbind(session: CdpSession, entry: BreakpointEntry | LogpointEntry): Promise<void> {
	if (entry.pending) return;
	if (entry.meta.kind === "function") {
		await session.functionBreakpoints.remove(entry.remoteId);
		return;
	}
	await session.cdp?.send("Debugger.removeBreakpoint", { breakpointId: entry.remoteId });
}

/** What the user should know about how a function breakpoint is held */
function functionNote(
	session: CdpSession,
	entry: BreakpointEntry | LogpointEntry,
): string | undefined {
	if (entry.meta.kind !== "function") return undefined;
	if (entry.meta.fnFound) return "left in the process by an earlier session";
	return entry.pending ? undefined : session.functionBreakpoints.describe(entry.remoteId);
}
