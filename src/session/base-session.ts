import { BUFFER_TRIM_BATCH, MAX_BUFFERED_MESSAGES } from "../constants.ts";
import { type Owned, RefTable } from "../refs/ref-table.ts";
import { SessionEvents } from "./events.ts";
import type {
	BreakableLocation,
	BreakpointListItem,
	BreakpointResult,
	EvalResult,
	ExceptionPauseMode,
	PendingConfig,
	PropEntry,
	RefScope,
	ScopeEntry,
	ScriptEntry,
	Session,
	SessionFeatures,
	SetVarResult,
	SourceMapReport,
	SourceResult,
	StackFrameEntry,
	ToggleResult,
	VarEntry,
} from "./session.ts";
import type {
	ConsoleMessage,
	ExceptionEntry,
	LaunchResult,
	PauseInfo,
	SessionStatus,
	StateOptions,
	StateSnapshot,
} from "./types.ts";

export interface WaitForStopOptions {
	waitForStop?: boolean;
	/** Infinity: no bound; the wait ends with a stop or the target going away */
	timeoutMs?: number;
	throwOnTimeout?: boolean;
}

/**
 * BaseSession provides shared state management, ref tracking, and console/exception
 * buffering for all session types (CDP and DAP).
 *
 * Subclasses implement protocol-specific lifecycle, execution control, and inspection.
 */
export abstract class BaseSession implements Session {
	// ── Shared state ──────────────────────────────────────────────────
	refs: RefTable = new RefTable();
	state: "idle" | "running" | "paused" = "idle";
	pauseInfo: PauseInfo | null = null;
	consoleMessages: ConsoleMessage[] = [];
	exceptionEntries: ExceptionEntry[] = [];
	readonly session: string;
	startTime: number = Date.now();
	/** What happens to the target, as it happens */
	readonly events = new SessionEvents();

	abstract readonly features: SessionFeatures;

	// ── Source maps (overridden by subclasses) ─────────────────────
	abstract sourceMapReport(file?: string): SourceMapReport;
	abstract disableSourceMaps(): void;
	abstract attachSourceMap(file: string, mapPath: string): Promise<void>;
	abstract prettyPrintScript(file: string): Promise<void>;
	abstract refreshSourceMaps(): Promise<void>;

	constructor(session: string) {
		this.session = session;
	}

	// ── State helpers ─────────────────────────────────────────────────

	isPaused(): boolean {
		return this.state === "paused";
	}

	// ── Console & exceptions (shared implementation) ──────────────────

	getConsoleMessages(
		options: { level?: string; since?: number; clear?: boolean } = {},
	): ConsoleMessage[] {
		let messages = [...this.consoleMessages];
		if (options.level) {
			messages = messages.filter((m) => m.level === options.level);
		}
		if (options.since !== undefined && options.since > 0) {
			messages = messages.slice(-options.since);
		}
		if (options.clear) {
			this.consoleMessages = [];
		}
		return messages;
	}

	getExceptions(options: { since?: number } = {}): ExceptionEntry[] {
		let entries = [...this.exceptionEntries];
		if (options.since !== undefined && options.since > 0) {
			entries = entries.slice(-options.since);
		}
		return entries;
	}

	clearConsole(): void {
		this.consoleMessages = [];
	}

	/**
	 * Push a console message and trim buffer if needed.
	 * Subclasses call this from their protocol-specific event handlers.
	 */
	protected pushConsoleMessage(msg: ConsoleMessage): void {
		this.consoleMessages.push(msg);
		if (this.consoleMessages.length > MAX_BUFFERED_MESSAGES + BUFFER_TRIM_BATCH) {
			this.consoleMessages.splice(0, BUFFER_TRIM_BATCH);
		}
		this.events.emit("console", msg);
	}

	/**
	 * Push an exception entry and trim buffer if needed.
	 * Subclasses call this from their protocol-specific event handlers.
	 */
	protected pushException(entry: ExceptionEntry): void {
		this.exceptionEntries.push(entry);
		if (this.exceptionEntries.length > MAX_BUFFERED_MESSAGES + BUFFER_TRIM_BATCH) {
			this.exceptionEntries.splice(0, BUFFER_TRIM_BATCH);
		}
		this.events.emit("exception", entry);
	}

	/** Tells observers the breakpoint set changed; called after anything that changes it */
	notifyBreakpointsChanged(): void {
		this.events.emit("breakpointsChanged", undefined);
	}

	/**
	 * Reset shared state to idle. Subclasses should call this in their stop()
	 * implementations after performing protocol-specific cleanup.
	 */
	/** `keepBreakpoints`: the target is replaced by its next run (a restart), which they are for */
	protected resetState(options: { keepBreakpoints?: boolean } = {}): void {
		this.state = "idle";
		this.pauseInfo = null;
		if (options.keepBreakpoints) this.refs.clearAllButBreakpoints();
		else this.refs.clearAll();
		this.consoleMessages = [];
		this.exceptionEntries = [];
	}

	// ── Pending config ───────────────────────────────────────────────

	/**
	 * Apply pre-launch config accumulated by the daemon.
	 * No-op by default (CDP has nothing to apply). Overridden by DapSession.
	 */
	applyPendingConfig(_config: PendingConfig): void {}

	// ── Abstract methods (protocol-specific) ──────────────────────────

	abstract launch(
		command: string[],
		options?: { brk?: boolean; port?: number },
	): Promise<LaunchResult>;
	abstract attach(target: string): Promise<{ wsUrl: string }>;
	abstract getStatus(): SessionStatus;
	abstract stop(): Promise<void>;
	abstract restart(options?: { brk?: boolean }): Promise<LaunchResult>;

	abstract continue(options?: WaitForStopOptions): Promise<void>;
	abstract step(mode: "over" | "into" | "out", options?: WaitForStopOptions): Promise<void>;
	abstract waitUntilStopped(options?: WaitForStopOptions): Promise<void>;
	abstract pause(): Promise<void>;
	abstract runTo(file: string, line: number): Promise<void>;
	abstract restartFrame(frameRef?: string): Promise<{ status: string }>;

	abstract buildState(options?: StateOptions): Promise<StateSnapshot>;

	abstract setBreakpoint(
		file: string,
		line: number,
		options?: { condition?: string; hitCount?: number; urlRegex?: string; column?: number } & Owned,
	): Promise<BreakpointResult>;
	abstract removeBreakpoint(ref: string): Promise<void>;
	abstract removeAllBreakpoints(): Promise<void>;
	abstract listBreakpoints(options?: { pending?: boolean }): BreakpointListItem[];
	abstract toggleBreakpoint(ref: string): Promise<ToggleResult>;
	abstract getBreakableLocations(
		file: string,
		startLine: number,
		endLine: number,
	): Promise<BreakableLocation[]>;
	abstract setLogpoint(
		file: string,
		line: number,
		template: string,
		options?: { condition?: string; maxEmissions?: number } & Owned,
	): Promise<BreakpointResult>;
	abstract setExceptionPause(mode: ExceptionPauseMode): Promise<void>;

	abstract eval(
		expression: string,
		options?: {
			frame?: string;
			awaitPromise?: boolean;
			throwOnSideEffect?: boolean;
			timeout?: number;
		} & RefScope,
	): Promise<EvalResult>;
	abstract getVars(
		options?: { frame?: string; names?: string[]; allScopes?: boolean } & RefScope,
	): Promise<VarEntry[]>;
	abstract getProps(
		ref: string,
		options?: { own?: boolean; internal?: boolean; depth?: number } & RefScope,
	): Promise<PropEntry[]>;
	abstract getScopes(options?: { frame?: string } & RefScope): Promise<ScopeEntry[]>;
	abstract getSource(options?: {
		file?: string;
		lines?: number;
		all?: boolean;
		generated?: boolean;
	}): Promise<SourceResult>;
	abstract getScripts(filter?: string): ScriptEntry[];
	abstract getStack(
		options?: { asyncDepth?: number; generated?: boolean; filter?: string } & RefScope,
	): StackFrameEntry[];
	abstract searchInScripts(
		query: string,
		options?: { scriptId?: string; isRegex?: boolean; caseSensitive?: boolean },
	): Promise<Array<{ url: string; line: number; column: number; content: string }>>;

	abstract setVariable(
		varName: string,
		value: string,
		options?: { frame?: string } & RefScope,
	): Promise<SetVarResult>;
	abstract setReturnValue(value: string): Promise<{ value: string; type: string }>;
	abstract hotpatch(
		file: string,
		newSource: string,
		options?: { dryRun?: boolean },
	): Promise<{ status: string; callFrames?: unknown[]; exceptionDetails?: unknown }>;

	abstract addBlackbox(patterns: string[]): Promise<string[] | string>;
	abstract listBlackbox(): string[];
	abstract removeBlackbox(patterns: string[]): Promise<string[] | string>;
}
