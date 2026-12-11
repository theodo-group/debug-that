import { basename } from "node:path";
import type { DebugProtocol } from "@vscode/debugprotocol";
import type { Logger } from "../logger/index.ts";
import type { BreakpointListItem, Session } from "../session/session.ts";
import {
	AGENT_BREAKPOINT_EVENT,
	type AgentBreakpointEventBody,
	type EditorBreakpointArguments,
	type ShownBreakpoint,
} from "./protocol.ts";
import {
	type EditorPaths,
	hitCountOf,
	localPath,
	logMessageToTemplate,
	pathBySuffix,
	realPath,
	templateToLogMessage,
} from "./translate.ts";

interface Tracked {
	ref: string;
	/** The IDE holds it: leaving it out of a later request means removing it */
	acknowledged: boolean;
	shown: ShownBreakpoint;
	/** Lines the IDE may name it by: the one asked for and the one it bound on */
	lines: Set<number>;
}

export interface BreakpointSyncOptions {
	/** The client is the debug-that extension, which takes AGENT_BREAKPOINT_EVENT */
	extension: boolean;
	/** How the editor names the program's files */
	paths: EditorPaths;
	send(event: string, body: unknown): void;
	log: Logger<"bridge">;
}

/**
 * Keeps one set of breakpoints between the IDE and the session: the IDE's
 * per-file requests become session breakpoints, and the session's own (the
 * agent's) become IDE breakpoints. Who set which is the session's to know
 * (`owner`); this only tracks what the IDE was told and what it holds. Every change goes through one queue, so a
 * request never sees half of another.
 *
 * DAP sends a file's whole list, and what a list leaves out is to be removed.
 * That is a guess: a list sent a moment before the agent set a breakpoint
 * leaves it out without meaning to. The extension does not make the bridge
 * guess: its lists only add, and it says what its user removed or switched
 * off (editorChanged). A plain DAP client can only be guessed at, so what it
 * leaves out is removed once it held it.
 */
export class BreakpointSync {
	private tracked = new Map<string, Tracked>();
	private nextId = 1;
	private queue: Promise<unknown> = Promise.resolve();
	/** Told to the IDE only once its configuration is done */
	private live = false;
	private reconcileScheduled = false;

	constructor(
		private readonly session: () => Session | null,
		private readonly options: BreakpointSyncOptions,
	) {}

	// ── IDE → session ───────────────────────────────────────────────

	/** DAP setBreakpoints: the whole set for one file */
	async setSourceBreakpoints(
		args: DebugProtocol.SetBreakpointsArguments,
	): Promise<DebugProtocol.Breakpoint[]> {
		return this.enqueue(() => this.applySource(args));
	}

	/** The extension's user removed, disabled or enabled a breakpoint in the editor, whoever had set it */
	editorChanged(args: EditorBreakpointArguments): Promise<void> {
		return this.enqueue(async () => {
			const session = this.requireSession();
			const item = this.findAt(session, args);
			if (!item) return; // Gone already, or never the session's
			if (args.change === "enabled") {
				if (item.disabled) await session.toggleBreakpoint(item.ref);
				return;
			}
			// A runtime that cannot switch a breakpoint off can only lose it
			if (args.change === "disabled" && session.features.breakpointToggle) {
				if (!item.disabled) await session.toggleBreakpoint(item.ref);
				return;
			}
			await session.removeBreakpoint(item.ref);
			this.tracked.delete(item.ref);
			this.options.log.info("breakpoint.removed.by.ide", { ref: item.ref });
		});
	}

	/** DAP setFunctionBreakpoints: the whole set of function breakpoints */
	async setFunctionBreakpoints(
		args: DebugProtocol.SetFunctionBreakpointsArguments,
	): Promise<DebugProtocol.Breakpoint[]> {
		return this.enqueue(() => this.applyFunctions(args.breakpoints));
	}

	// ── Session → IDE ───────────────────────────────────────────────

	/** The IDE is configured: from now on it hears of the session's breakpoints */
	goLive(): Promise<void> {
		this.live = true;
		return this.enqueue(() => this.reconcile());
	}

	/** The session's breakpoint set changed; tells the IDE what differs, once things settle */
	changed(): void {
		if (this.reconcileScheduled) return;
		this.reconcileScheduled = true;
		setTimeout(() => {
			this.reconcileScheduled = false;
			this.enqueue(() => this.reconcile()).catch((err) => {
				this.options.log.warn("breakpoint.reconcile.failed", { error: String(err) });
			});
		}, 0);
	}

	/** The IDE leaves: its breakpoints leave the session with it */
	release(): Promise<void> {
		return this.enqueue(async () => {
			// By the session's own record of who set what, not by what this connection saw
			const session = this.session();
			for (const item of session?.listBreakpoints() ?? []) {
				if (item.owner !== "ide") continue;
				await session?.removeBreakpoint(item.ref).catch((err) => {
					this.options.log.debug("breakpoint.release.failed", {
						ref: item.ref,
						error: String(err),
					});
				});
			}
			this.tracked.clear();
			this.live = false;
		});
	}

	// ── Internals ───────────────────────────────────────────────────

	private enqueue<T>(work: () => Promise<T>): Promise<T> {
		const run = this.queue.then(work, work);
		this.queue = run.catch(() => {});
		return run;
	}

	private async applySource(
		args: DebugProtocol.SetBreakpointsArguments,
	): Promise<DebugProtocol.Breakpoint[]> {
		const wanted: DebugProtocol.SourceBreakpoint[] =
			args.breakpoints ?? args.lines?.map((line) => ({ line })) ?? [];
		const path = args.source.path;
		if (!path) {
			const message = "Breakpoints need a file on disk";
			return wanted.map((bp) => ({ verified: false, line: bp.line, message }));
		}
		const session = this.requireSession();
		const existing = session
			.listBreakpoints()
			.filter((item) => item.fn === undefined && this.samePath(item.url, path, session));

		// Matched first, dropped next, created last: an engine takes one breakpoint
		// per spot, so a changed one (a condition edited, a breakpoint turned
		// logpoint) can only be set once the old one is gone
		const used = new Set<string>();
		const matches = wanted.map((want) => {
			const match = this.matchSource(existing, used, want);
			if (match) used.add(match.ref);
			return match;
		});
		const changed = new Set(wanted.filter((_, i) => !matches[i]).map((want) => want.line));
		await this.removeDropped(session, existing, used, (item) =>
			[item.line, ...(this.tracked.get(item.ref)?.lines ?? [])].some((line) => changed.has(line)),
		);
		const results: DebugProtocol.Breakpoint[] = [];
		for (const [i, want] of wanted.entries()) {
			const match = matches[i];
			const shown = match
				? await this.adopt(session, match, want.line, want.logMessage)
				: await this.createSource(session, path, want);
			results.push(this.toDap(shown));
		}
		return results;
	}

	private async applyFunctions(
		wanted: DebugProtocol.FunctionBreakpoint[],
	): Promise<DebugProtocol.Breakpoint[]> {
		const session = this.requireSession();
		const existing = session.listBreakpoints().filter((item) => item.fn !== undefined);
		const used = new Set<string>();
		const matches = wanted.map((want) => {
			const match = existing.find(
				(item) =>
					!used.has(item.ref) &&
					item.fn === want.name &&
					sameCondition(item.condition, want.condition) &&
					sameHitCount(item.hitCount, want.hitCondition),
			);
			if (match) used.add(match.ref);
			return match;
		});
		const changed = new Set(wanted.filter((_, i) => !matches[i]).map((want) => want.name));
		await this.removeDropped(
			session,
			existing,
			used,
			(item) => item.fn !== undefined && changed.has(item.fn),
		);
		const results: DebugProtocol.Breakpoint[] = [];
		for (const [i, want] of wanted.entries()) {
			const match = matches[i];
			results.push(
				this.toDap(
					match ? await this.adopt(session, match) : await this.createFunction(session, want),
				),
			);
		}
		return results;
	}

	/**
	 * Removes what a request takes away. From the extension, only what an
	 * entry of the request replaces: the same spot, behaving differently (a
	 * condition edited, a breakpoint turned logpoint). From a plain client,
	 * also what it held and no longer lists; a disabled one it simply does
	 * not list.
	 */
	private async removeDropped(
		session: Session,
		existing: BreakpointListItem[],
		used: Set<string>,
		replaced: (item: BreakpointListItem) => boolean,
	): Promise<void> {
		for (const item of existing) {
			if (used.has(item.ref)) continue;
			const leftOut =
				!this.options.extension && this.tracked.get(item.ref)?.acknowledged && !item.disabled;
			if (!replaced(item) && !leftOut) continue;
			try {
				await session.removeBreakpoint(item.ref);
				this.tracked.delete(item.ref);
				this.options.log.info("breakpoint.removed.by.ide", { ref: item.ref });
			} catch (err) {
				this.options.log.debug("breakpoint.remove.failed", { ref: item.ref, error: String(err) });
			}
		}
	}

	/**
	 * The session breakpoint a requested one is: one the IDE already holds,
	 * else any with the same line and behavior, else the echo of one the
	 * IDE was told of without the details it could not keep.
	 */
	private matchSource(
		existing: BreakpointListItem[],
		used: Set<string>,
		want: DebugProtocol.SourceBreakpoint,
	): BreakpointListItem | undefined {
		const free = existing.filter((item) => !used.has(item.ref));
		const same = free.filter((item) => this.answers(item, want));
		return (
			same.find((item) => this.tracked.get(item.ref)?.acknowledged) ??
			same[0] ??
			free.find((item) => {
				const tracked = this.tracked.get(item.ref);
				return tracked && !tracked.acknowledged && tracked.lines.has(want.line);
			})
		);
	}

	private answers(item: BreakpointListItem, want: DebugProtocol.SourceBreakpoint): boolean {
		const tracked = this.tracked.get(item.ref);
		if (item.line !== want.line && !tracked?.lines.has(want.line)) return false;
		if (!sameCondition(item.condition, want.condition)) return false;
		if (want.logMessage) {
			return (
				item.type === "LP" &&
				(tracked?.shown.logMessage === want.logMessage ||
					item.template === logMessageToTemplate(want.logMessage) ||
					(item.template !== undefined && templateToLogMessage(item.template) === want.logMessage))
			);
		}
		return item.type === "BP" && sameHitCount(item.hitCount, want.hitCondition);
	}

	/** A session breakpoint the IDE now holds; enabled again if it was disabled */
	private async adopt(
		session: Session,
		item: BreakpointListItem,
		line?: number,
		logMessage?: string,
	): Promise<ShownBreakpoint> {
		let current = item;
		if (item.disabled) {
			await session.toggleBreakpoint(item.ref);
			current = session.listBreakpoints().find((bp) => bp.ref === item.ref) ?? item;
		}
		const tracked = this.track(session, current);
		tracked.acknowledged = true;
		if (line !== undefined) tracked.lines.add(line);
		if (logMessage) tracked.shown.logMessage = logMessage;
		return tracked.shown;
	}

	private async createSource(
		session: Session,
		path: string,
		want: DebugProtocol.SourceBreakpoint,
	): Promise<ShownBreakpoint> {
		const id = this.nextId++;
		const condition = want.condition?.trim() || undefined;
		// The session matches files as the program names them
		const program = this.options.paths.toProgram(path);
		try {
			const result = want.logMessage
				? await session.setLogpoint(program, want.line, logMessageToTemplate(want.logMessage), {
						condition,
						owner: "ide",
					})
				: await session.setBreakpoint(program, want.line, {
						condition,
						hitCount: hitCountOf(want.hitCondition),
						column: want.column,
						owner: "ide",
					});
			const shown: ShownBreakpoint = {
				id,
				path,
				line: result.location.line,
				enabled: true,
				verified: !result.pending,
			};
			if (result.location.column !== undefined) shown.column = result.location.column;
			if (condition) shown.condition = condition;
			if (want.hitCondition) shown.hitCondition = want.hitCondition;
			if (want.logMessage) shown.logMessage = want.logMessage;
			if (result.pending) shown.message = PENDING_MESSAGE;
			this.tracked.set(result.ref, {
				ref: result.ref,
				acknowledged: true,
				shown,
				lines: new Set([want.line, result.location.line]),
			});
			this.options.log.info("breakpoint.set.by.ide", { ref: result.ref, path, line: want.line });
			return shown;
		} catch (err) {
			return { id, path, line: want.line, enabled: true, verified: false, message: errorText(err) };
		}
	}

	private async createFunction(
		session: Session,
		want: DebugProtocol.FunctionBreakpoint,
	): Promise<ShownBreakpoint> {
		const id = this.nextId++;
		const failed = (message: string): ShownBreakpoint => ({
			id,
			functionName: want.name,
			enabled: true,
			verified: false,
			message,
		});
		if (!session.features.functionBreakpoints || !session.setFunctionBreakpoint) {
			return failed("This runtime has no function breakpoints");
		}
		try {
			const condition = want.condition?.trim() || undefined;
			const options = { condition, hitCount: hitCountOf(want.hitCondition), owner: "ide" as const };
			const set = session.setFunctionBreakpoint.bind(session);
			// The IDE gives a function's name, which the session reaches as a path
			// from the global scope; a function in a module's scope, by name only
			const { ref, note } = await set(want.name, options).catch((err) =>
				set(want.name, { ...options, byName: true }).catch(() => {
					throw err;
				}),
			);
			const item = session.listBreakpoints().find((bp) => bp.ref === ref);
			const shown: ShownBreakpoint = {
				id,
				functionName: want.name,
				enabled: true,
				verified: item ? !item.pending : true,
			};
			if (condition) shown.condition = condition;
			if (want.hitCondition) shown.hitCondition = want.hitCondition;
			if (note) shown.message = note;
			this.tracked.set(ref, {
				ref,
				acknowledged: true,
				shown,
				lines: new Set(),
			});
			return shown;
		} catch (err) {
			return failed(errorText(err));
		}
	}

	/** Tells the IDE of the session's breakpoints it has not heard of, or heard of differently */
	private async reconcile(): Promise<void> {
		const session = this.session();
		if (!this.live || !session) return;
		const seen = new Set<string>();
		for (const item of session.listBreakpoints()) {
			const tracked = this.tracked.get(item.ref);
			if (!tracked) {
				const shown = this.shownOf(session, item, 0);
				if (!shown) continue; // Not where the IDE can show it (a non-file URL)
				seen.add(item.ref);
				const added = this.track(session, item);
				this.announce("new", added.shown);
				continue;
			}
			seen.add(item.ref);
			const now = this.shownOf(session, item, tracked.shown.id);
			if (!now) continue;
			const next: ShownBreakpoint = {
				...tracked.shown,
				line: now.line,
				column: now.column,
				enabled: now.enabled,
				verified: now.verified,
				message: now.message,
			};
			if (!sameState(tracked.shown, next)) {
				tracked.shown = next;
				if (next.line !== undefined) tracked.lines.add(next.line);
				this.announce("changed", next);
			}
		}
		for (const [ref, tracked] of this.tracked) {
			if (seen.has(ref)) continue;
			this.tracked.delete(ref);
			this.announce("removed", tracked.shown);
		}
	}

	private announce(reason: AgentBreakpointEventBody["reason"], shown: ShownBreakpoint): void {
		if (this.options.extension) {
			this.options.send(AGENT_BREAKPOINT_EVENT, { reason, breakpoint: shown });
			// VS Code knows the ids it holds: it updates or drops those itself
			if (reason !== "new") {
				this.options.send("breakpoint", { reason, breakpoint: this.toDap(shown) });
			}
			return;
		}
		// Plain DAP clients add a breakpoint from an event only where a source names it
		if (reason === "new" && !shown.path) return;
		this.options.send("breakpoint", { reason, breakpoint: this.toDap(shown) });
	}

	/** The entry for a session breakpoint, made on first sight */
	private track(session: Session, item: BreakpointListItem): Tracked {
		const existing = this.tracked.get(item.ref);
		if (existing) return existing;
		const id = this.nextId++;
		const shown = this.shownOf(session, item, id) ?? {
			id,
			enabled: !item.disabled,
			verified: false,
		};
		const tracked: Tracked = {
			ref: item.ref,
			// A plain client holds what it is told of (a breakpoint in a file); the
			// extension says so by asking for it
			acknowledged: !this.options.extension && item.fn === undefined && shown.path !== undefined,
			shown,
			lines: new Set(item.fn === undefined ? [item.line] : []),
		};
		this.tracked.set(item.ref, tracked);
		return tracked;
	}

	private shownOf(session: Session, item: BreakpointListItem, id: number): ShownBreakpoint | null {
		const enabled = !item.disabled;
		const shown: ShownBreakpoint = { id, enabled, verified: enabled && !item.pending };
		if (item.fn !== undefined) {
			shown.functionName = item.fn;
		} else {
			const path = this.pathOf(item.url, session);
			if (!path) return null;
			shown.path = this.options.paths.toEditor(path);
			shown.line = item.line;
			if (item.column !== undefined) shown.column = item.column;
		}
		if (item.condition) shown.condition = item.condition;
		if (item.hitCount !== undefined && item.hitCount > 1) shown.hitCondition = `>=${item.hitCount}`;
		if (item.template !== undefined) shown.logMessage = templateToLogMessage(item.template);
		if (item.disabled) shown.message = "Disabled";
		else if (item.pending) shown.message = PENDING_MESSAGE;
		else if (item.note) shown.message = item.note;
		return shown;
	}

	private toDap(shown: ShownBreakpoint): DebugProtocol.Breakpoint {
		const bp: DebugProtocol.Breakpoint = { id: shown.id, verified: shown.verified };
		if (shown.path) bp.source = { name: basename(shown.path), path: shown.path };
		if (shown.line !== undefined) bp.line = shown.line;
		if (shown.column !== undefined) bp.column = shown.column;
		if (shown.message) bp.message = shown.message;
		return bp;
	}

	/** A local path for a session URL; a short name (`app.js`) by the files the IDE or session know */
	private pathOf(url: string, session: Session): string | null {
		const local = localPath(url);
		if (local) return local;
		const known = new Set<string>();
		for (const tracked of this.tracked.values())
			if (tracked.shown.path) known.add(tracked.shown.path);
		for (const script of session.getScripts()) {
			const path = localPath(script.url);
			if (path) known.add(path);
		}
		return pathBySuffix(url, known);
	}

	/** The session breakpoint at a place in the editor */
	private findAt(
		session: Session,
		where: EditorBreakpointArguments,
	): BreakpointListItem | undefined {
		const items = session.listBreakpoints();
		if (where.functionName !== undefined) {
			return items.find((item) => item.fn === where.functionName);
		}
		const { path, line } = where;
		if (!path || line === undefined) return undefined;
		const there = items.filter(
			(item) =>
				item.fn === undefined &&
				(item.line === line || this.tracked.get(item.ref)?.lines.has(line)) &&
				this.samePath(item.url, path, session),
		);
		return there.find((item) => item.column === where.column) ?? there[0];
	}

	private samePath(url: string, path: string, session: Session): boolean {
		// The same name is the same file, on disk or not (a script a vm names)
		if (url === path) return true;
		const local = this.pathOf(url, session);
		return local !== null && (local === path || realPath(local) === realPath(path));
	}

	private requireSession(): Session {
		const session = this.session();
		if (!session) throw new Error("No program is being debugged yet");
		return session;
	}
}

const PENDING_MESSAGE = "Waiting for the script to load";

function sameCondition(a: string | undefined, b: string | undefined): boolean {
	return (a?.trim() || undefined) === (b?.trim() || undefined);
}

function sameHitCount(count: number | undefined, condition: string | undefined): boolean {
	let wanted: number | undefined;
	try {
		wanted = hitCountOf(condition);
	} catch {
		return false;
	}
	const norm = (n: number | undefined) => (n === undefined || n <= 1 ? undefined : n);
	return norm(count) === norm(wanted);
}

function sameState(a: ShownBreakpoint, b: ShownBreakpoint): boolean {
	return (
		a.line === b.line &&
		a.column === b.column &&
		a.enabled === b.enabled &&
		a.verified === b.verified &&
		a.message === b.message
	);
}

function errorText(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}
