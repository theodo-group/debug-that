export type RefType = "v" | "f" | "o" | "BP" | "LP" | "HS";

// ── Typed meta for breakpoints and logpoints ──────────────────────

/** A breakpoint or logpoint on a line of a file, as shown and as bound */
export interface FileMeta {
	kind: "file";
	url: string;
	line: number;
	/** Counted from 1, set only when the breakpoint was pinned to a column */
	column?: number;
	originalUrl?: string;
	originalLine?: number;
	generatedUrl?: string;
	generatedLine?: number;
	urlRegex?: string;
}

/** A breakpoint or logpoint on calls of a function */
export interface FunctionMeta {
	kind: "function";
	/** How the target was named: a path, or "name (@vN)" for an object ref */
	fn: string;
	/** Path the function was found at; absent when set on an object ref */
	fnPath?: string;
	fnByName?: boolean;
	/** Left in the process by an earlier session and adopted on attach */
	fnFound?: boolean;
}

/**
 * Who set a breakpoint, when not the agent through the CLI: the human in an
 * IDE on the bridge. Kept with the breakpoint, so it holds through a toggle,
 * a restart, and the IDE's connection coming and going.
 */
export type BreakpointOwner = "ide";

export interface Owned {
	owner?: BreakpointOwner;
}

export type BreakpointMeta = (FileMeta | FunctionMeta) &
	Owned & { condition?: string; hitCount?: number };

export type LogpointMeta = (FileMeta | FunctionMeta) &
	Owned & {
		template: string;
		condition?: string;
		maxEmissions?: number;
	};

// ── Entry types ───────────────────────────────────────────────────

export interface BoundBreakpointEntry {
	ref: string;
	type: "BP";
	pending?: false;
	remoteId: string;
	name?: string;
	meta: BreakpointMeta;
}

export interface PendingBreakpointEntry {
	ref: string;
	type: "BP";
	pending: true;
	remoteId?: undefined;
	name?: string;
	meta: BreakpointMeta;
}

export type BreakpointEntry = BoundBreakpointEntry | PendingBreakpointEntry;

export interface BoundLogpointEntry {
	ref: string;
	type: "LP";
	pending?: false;
	remoteId: string;
	name?: string;
	meta: LogpointMeta;
}

export interface PendingLogpointEntry {
	ref: string;
	type: "LP";
	pending: true;
	remoteId?: undefined;
	name?: string;
	meta: LogpointMeta;
}

export type LogpointEntry = BoundLogpointEntry | PendingLogpointEntry;

/** A frame of the current pause; its index picks the frame for eval, vars and state */
export interface FrameMeta {
	frameIndex: number;
}

export interface FrameEntry {
	ref: string;
	type: "f";
	pending?: false;
	remoteId: string;
	name?: string;
	/** Absent when the session resolves frames itself (DAP) */
	meta?: FrameMeta;
}

/** Entries that are always bound (v, o, HS). No typed meta. */
export interface SimpleEntry {
	ref: string;
	type: "v" | "o" | "HS";
	pending?: false;
	remoteId: string;
	name?: string;
	meta?: Record<string, unknown>;
}

export type RefEntry = BreakpointEntry | LogpointEntry | FrameEntry | SimpleEntry;
export type BoundEntry = BoundBreakpointEntry | BoundLogpointEntry | FrameEntry | SimpleEntry;

// ── Prefix map ────────────────────────────────────────────────────

const PREFIXES: Record<RefType, string> = {
	v: "@v",
	f: "@f",
	o: "@o",
	BP: "BP#",
	LP: "LP#",
	HS: "HS#",
};

// ── RefTable ──────────────────────────────────────────────────────

export class RefTable {
	private entries = new Map<string, RefEntry>();
	private counters: Record<RefType, number> = {
		v: 1,
		f: 0,
		o: 1,
		BP: 1,
		LP: 1,
		HS: 1,
	};

	// ── Typed add methods ─────────────────────────────────────────

	/** `ref` restores one taken out earlier (a disabled breakpoint), so it keeps its name */
	addBreakpoint(remoteId: string, meta: BreakpointMeta, ref = this.nextRef("BP")): string {
		const entry: BoundBreakpointEntry = { ref, type: "BP", remoteId, meta };
		this.entries.set(ref, entry);
		return ref;
	}

	addPendingBreakpoint(meta: BreakpointMeta, ref = this.nextRef("BP")): string {
		const entry: PendingBreakpointEntry = { ref, type: "BP", pending: true, meta };
		this.entries.set(ref, entry);
		return ref;
	}

	addLogpoint(remoteId: string, meta: LogpointMeta, ref = this.nextRef("LP")): string {
		const entry: BoundLogpointEntry = { ref, type: "LP", remoteId, meta };
		this.entries.set(ref, entry);
		return ref;
	}

	addPendingLogpoint(meta: LogpointMeta, ref = this.nextRef("LP")): string {
		const entry: PendingLogpointEntry = { ref, type: "LP", pending: true, meta };
		this.entries.set(ref, entry);
		return ref;
	}

	addVar(remoteId: string, name?: string, meta?: Record<string, unknown>): string {
		return this.addSimple("v", remoteId, name, meta);
	}

	addFrame(remoteId: string, name?: string, meta?: FrameMeta): string {
		const ref = this.nextRef("f");
		const entry: FrameEntry = { ref, type: "f", remoteId };
		if (name !== undefined) entry.name = name;
		if (meta !== undefined) entry.meta = meta;
		this.entries.set(ref, entry);
		return ref;
	}

	addObject(remoteId: string, name?: string, meta?: Record<string, unknown>): string {
		return this.addSimple("o", remoteId, name, meta);
	}

	addHeapSnapshot(remoteId: string, meta?: Record<string, unknown>): string {
		return this.addSimple("HS", remoteId, undefined, meta);
	}

	// ── Lookup ────────────────────────────────────────────────────

	resolve(ref: string): RefEntry | undefined {
		return this.entries.get(ref);
	}

	resolveId(ref: string): string | undefined {
		const entry = this.entries.get(ref);
		return entry?.pending ? undefined : entry?.remoteId;
	}

	findByRemoteId(remoteId: string): BoundEntry | undefined {
		for (const entry of this.entries.values()) {
			if (!entry.pending && entry.remoteId === remoteId) return entry;
		}
		return undefined;
	}

	// ── Breakpoint/logpoint queries ───────────────────────────────

	listBreakpoints(options: {
		pending: true;
		logpoints?: boolean;
	}): (PendingBreakpointEntry | PendingLogpointEntry)[];
	listBreakpoints(options: {
		pending: false;
		logpoints?: boolean;
	}): (BoundBreakpointEntry | BoundLogpointEntry)[];
	listBreakpoints(options?: {
		pending?: boolean;
		logpoints?: boolean;
	}): (BreakpointEntry | LogpointEntry)[];
	listBreakpoints(options?: {
		pending?: boolean;
		logpoints?: boolean;
	}): (BreakpointEntry | LogpointEntry)[] {
		const includeLP = options?.logpoints !== false;
		const result: (BreakpointEntry | LogpointEntry)[] = [];
		for (const entry of this.entries.values()) {
			if (entry.type !== "BP" && entry.type !== "LP") continue;
			if (entry.type === "LP" && !includeLP) continue;
			if (options?.pending !== undefined && !!entry.pending !== options.pending) continue;
			result.push(entry);
		}
		return result;
	}

	// ── Bind a pending entry ──────────────────────────────────────

	bind(ref: string, remoteId: string): void {
		const entry = this.entries.get(ref);
		if (!entry) throw new Error(`Cannot bind unknown ref: ${ref}`);
		if (entry.type === "BP") {
			const bound: BoundBreakpointEntry = {
				ref: entry.ref,
				type: "BP",
				remoteId,
				name: entry.name,
				meta: entry.meta,
			};
			this.entries.set(ref, bound);
		} else if (entry.type === "LP") {
			const bound: BoundLogpointEntry = {
				ref: entry.ref,
				type: "LP",
				remoteId,
				name: entry.name,
				meta: entry.meta,
			};
			this.entries.set(ref, bound);
		} else {
			throw new Error(`Cannot bind non-breakpoint ref: ${ref}`);
		}
	}

	/**
	 * A bound breakpoint or logpoint waits again: its target is gone (a
	 * restart) and it binds anew, under the same ref, once its file loads.
	 */
	unbind(ref: string): void {
		const entry = this.entries.get(ref);
		if (!entry || entry.pending) return;
		if (entry.type === "BP") {
			this.entries.set(ref, { ref, type: "BP", pending: true, name: entry.name, meta: entry.meta });
		} else if (entry.type === "LP") {
			this.entries.set(ref, { ref, type: "LP", pending: true, name: entry.name, meta: entry.meta });
		}
	}

	// ── Cleanup ───────────────────────────────────────────────────

	remove(ref: string): boolean {
		return this.entries.delete(ref);
	}

	clearVolatile(): void {
		for (const [key, entry] of this.entries) {
			if (entry.type === "v" || entry.type === "f") {
				this.entries.delete(key);
			}
		}
		this.counters.v = 1;
		this.counters.f = 0;
	}

	clearObjects(): void {
		for (const [key, entry] of this.entries) {
			if (entry.type === "o") {
				this.entries.delete(key);
			}
		}
		this.counters.o = 1;
	}

	clearAll(): void {
		this.entries.clear();
		this.counters = { v: 1, f: 0, o: 1, BP: 1, LP: 1, HS: 1 };
	}

	/** Forgets what named the target's values; breakpoints and logpoints keep their refs */
	clearAllButBreakpoints(): void {
		for (const [key, entry] of this.entries) {
			if (entry.type !== "BP" && entry.type !== "LP") this.entries.delete(key);
		}
		this.counters = { ...this.counters, v: 1, f: 0, o: 1, HS: 1 };
	}

	/** Raw list by type. Prefer listBreakpoints() for BP/LP. */
	list(type: RefType): RefEntry[] {
		const result: RefEntry[] = [];
		for (const entry of this.entries.values()) {
			if (entry.type === type) {
				result.push(entry);
			}
		}
		return result;
	}

	// ── Private ───────────────────────────────────────────────────

	private nextRef(type: RefType): string {
		const num = this.counters[type];
		this.counters[type] = num + 1;
		return `${PREFIXES[type]}${num}`;
	}

	private addSimple(
		type: "v" | "o" | "HS",
		remoteId: string,
		name?: string,
		meta?: Record<string, unknown>,
	): string {
		const ref = this.nextRef(type);
		const entry: SimpleEntry = { ref, type, remoteId };
		if (name !== undefined) entry.name = name;
		if (meta !== undefined) entry.meta = meta;
		this.entries.set(ref, entry);
		return ref;
	}
}
