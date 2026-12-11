import type { BreakpointOwner, Owned, RefTable } from "../refs/ref-table.ts";
import type { SessionEvents } from "./events.ts";
import type {
	AttachResult,
	ConsoleMessage,
	ExceptionEntry,
	LaunchResult,
	SessionStatus,
	StateOptions,
	StateSnapshot,
} from "./types.ts";

// ── Session features ─────────────────────────────────────────────────
//
// Feature matrix this session exposes to the CLI. Named `SessionFeatures`
// rather than `SessionCapabilities` so it doesn't collide with the DAP
// spec's `DebugProtocol.Capabilities` (what the *adapter* advertises to us
// in its `initialize` response — see DapSession.adapterCapabilities).

export interface SessionFeatures {
	/** DAP: setFunctionBreakpoints */
	functionBreakpoints: boolean;
	/** CDP: logpoints via condition expression */
	logpoints: boolean;
	/** CDP: Debugger.setScriptSource */
	hotpatch: boolean;
	/** CDP: setBlackboxPatterns / setShouldBlackboxURL */
	blackboxing: boolean;
	/** DAP: modules request */
	modules: boolean;
	/** CDP: Debugger.restartFrame */
	restartFrame: boolean;
	/** CDP: Debugger.searchInContent */
	scriptSearch: boolean;
	/** CDP: source map resolution */
	sourceMapResolution: boolean;
	/** CDP: Debugger.getPossibleBreakpoints */
	breakableLocations: boolean;
	/** CDP: Debugger.setReturnValue */
	setReturnValue: boolean;
	/** DAP: LLDB source-map remapping */
	pathMapping: boolean;
	/** DAP: LLDB add-dsym */
	symbolLoading: boolean;
	/** CDP: Debugger.setBreakpointByUrl with condition toggling */
	breakpointToggle: boolean;
	/** CDP: restart via stop + re-launch */
	restart: boolean;
	/** CDP: pause as the program exits (catch exit) */
	exitPause: boolean;
}

// ── Shared result types ──────────────────────────────────────────────

export interface BreakpointResult {
	ref: string;
	location: { url: string; line: number; column?: number };
	pending?: boolean;
}

export interface BreakpointListItem {
	ref: string;
	type: "BP" | "LP";
	url: string;
	line: number;
	column?: number;
	condition?: string;
	hitCount?: number;
	template?: string;
	disabled?: boolean;
	pending?: boolean;
	originalUrl?: string;
	originalLine?: number;
	/** Function breakpoint target (JS: path or object, DAP: symbol) */
	fn?: string;
	/** How the breakpoint is held, when that matters to the user */
	note?: string;
	/** Set by the human in an IDE; absent on the agent's own */
	owner?: BreakpointOwner;
}

export interface SourceOptions {
	file?: string;
	/** Lines of context on each side */
	lines?: number;
	all?: boolean;
	generated?: boolean;
	/** Where to center, in the named file, counted from 1; else the paused position */
	at?: { line: number; column?: number };
}

export interface EvalResult {
	ref: string;
	type: string;
	value: string;
	objectId?: string;
	/** The whole value as text, when asked for */
	text?: string;
}

export interface VarEntry {
	ref: string;
	name: string;
	type: string;
	value: string;
	scope?: string;
}

/** A scope of a frame; its variables are the props of its ref */
export interface ScopeEntry {
	ref: string;
	name: string;
	/** As the engine calls it: local, closure, global, Locals, Registers, ... */
	kind: string;
	/** Holds many entries: read only when asked for */
	expensive: boolean;
}

export interface PropEntry {
	ref?: string;
	name: string;
	type: string;
	value: string;
	isOwn?: boolean;
	isAccessor?: boolean;
}

export interface StackFrameEntry {
	ref: string;
	functionName: string;
	file: string;
	line: number;
	column?: number;
	isAsync?: boolean;
	/** The file in full, when `file` names it relative to its script ("../src/app.ts") */
	path?: string;
}

export interface SourceResult {
	url: string;
	lines: Array<{ line: number; text: string; current?: boolean; column?: number }>;
}

export interface ScriptEntry {
	scriptId: string;
	url: string;
	sourceMapURL?: string;
}

export interface SetVarResult {
	name: string;
	oldValue?: string;
	newValue: string;
	type: string;
}

export interface ToggleResult {
	ref: string;
	state: "enabled" | "disabled";
}

export interface BreakableLocation {
	line: number;
	column: number;
}

export interface FunctionBreakpointResult {
	ref: string;
	/** How the breakpoint is held, when that matters to the user */
	note?: string;
}

export interface ModuleEntry {
	id: string;
	name: string;
	path?: string;
	symbolStatus?: string;
}

// ── Source map resolver interface (for entry.ts compatibility) ────────

export interface SourceMapInfo {
	scriptId: string;
	generatedUrl: string;
	mapUrl: string;
	sources: string[];
	hasSourcesContent: boolean;
}

export interface SourceMapReport {
	maps: SourceMapInfo[];
}

// ── Ref scope ───────────────────────────────────────────────────────

/**
 * The table inspection names what it shows in: the session's own, which the
 * CLI prints as @refs, unless another is given. An IDE passes its own, so
 * that what it reads leaves the refs the agent was just shown as they are.
 */
export interface RefScope {
	refs?: RefTable;
}

// ── Pending config ──────────────────────────────────────────────────
// Config accumulated before a session is connected (e.g. remaps set before launch).
// Each session type picks what it understands and ignores the rest.

export interface PendingConfig {
	remaps: [string, string][];
	symbolPaths: string[];
}

// ── Session interface ────────────────────────────────────────────────

export type ExceptionPauseMode = "all" | "uncaught" | "caught" | "none";

export interface Session {
	readonly features: SessionFeatures;
	/** What happens to the target, as it happens */
	readonly events: SessionEvents;

	// ── Source maps ────────────────────────────────────────────────
	sourceMapReport(file?: string): SourceMapReport;
	disableSourceMaps(): void;
	/** Pairs the script `file` names with a map file, read again as it changes */
	attachSourceMap(file: string, mapPath: string): Promise<void>;
	/** Shows the script `file` names formatted from now on, positions translated */
	prettyPrintScript(file: string): Promise<void>;
	/** Picks up the paired map files written since the last command */
	refreshSourceMaps(): Promise<void>;

	// ── Lifecycle ──────────────────────────────────────────────────
	/**
	 * Starts the program held for the debugger. `children` holds the
	 * processes it starts too, each at its first line until attached to
	 * (JavaScript on Node.js); without it they run as if not debugged.
	 */
	launch(
		command: string[],
		options?: { brk?: boolean; port?: number; children?: boolean },
	): Promise<LaunchResult>;
	attach(target: string): Promise<AttachResult>;
	applyPendingConfig(config: PendingConfig): void;
	getStatus(): SessionStatus;
	stop(): Promise<void>;
	/**
	 * Runs the launched program again from its start. Breakpoints and logpoints
	 * stay, under their refs, and bind as the new run loads their files.
	 * `brk` overrides, for this run, whether the launch pauses on entry.
	 */
	restart(options?: { brk?: boolean }): Promise<LaunchResult>;

	// ── Execution control ─────────────────────────────────────────
	/** Sets the paused program running. Where it stops next is for waitUntilStopped() to tell */
	continue(): Promise<void>;
	/** Sets the paused program running for one step. Its stop is for waitUntilStopped() to tell */
	step(mode: "over" | "into" | "out"): Promise<void>;
	/**
	 * True once the program is stopped: paused, or ended. At once if it is
	 * already. False if it still runs after timeoutMs; without one, the wait
	 * lasts as long as the program runs.
	 */
	waitUntilStopped(timeoutMs?: number): Promise<boolean>;
	pause(): Promise<void>;
	runTo(file: string, line: number): Promise<void>;
	restartFrame(frameRef?: string): Promise<{ status: string }>;

	// ── State ─────────────────────────────────────────────────────
	buildState(options?: StateOptions): Promise<StateSnapshot>;

	// ── Breakpoints ───────────────────────────────────────────────
	setBreakpoint(
		file: string,
		line: number,
		options?: {
			condition?: string;
			hitCount?: number;
			urlRegex?: string;
			column?: number;
		} & Owned,
	): Promise<BreakpointResult>;
	removeBreakpoint(ref: string): Promise<void>;
	removeAllBreakpoints(): Promise<void>;
	listBreakpoints(options?: { pending?: boolean }): BreakpointListItem[];
	toggleBreakpoint(ref: string): Promise<ToggleResult>;
	getBreakableLocations(
		file: string,
		startLine: number,
		endLine: number,
	): Promise<BreakableLocation[]>;
	setLogpoint(
		file: string,
		line: number,
		template: string,
		options?: { condition?: string; maxEmissions?: number } & Owned,
	): Promise<BreakpointResult>;
	setExceptionPause(mode: ExceptionPauseMode): Promise<void>;

	// ── Inspection ────────────────────────────────────────────────
	eval(
		expression: string,
		options?: {
			frame?: string;
			awaitPromise?: boolean;
			throwOnSideEffect?: boolean;
			timeout?: number;
			full?: boolean;
			/** What the value is for, as DAP adapters format by it: repl (the default), watch, hover */
			context?: "repl" | "watch" | "hover";
		} & RefScope,
	): Promise<EvalResult>;
	getVars(
		options?: { frame?: string; names?: string[]; allScopes?: boolean } & RefScope,
	): Promise<VarEntry[]>;
	getProps(
		ref: string,
		options?: { own?: boolean; internal?: boolean; depth?: number } & RefScope,
	): Promise<PropEntry[]>;
	/** The scopes of a frame, the top one by default, each a ref to read with getProps */
	getScopes(options?: { frame?: string } & RefScope): Promise<ScopeEntry[]>;
	getSource(options?: SourceOptions): Promise<SourceResult>;
	getScripts(filter?: string): ScriptEntry[];
	getStack(
		options?: { asyncDepth?: number; generated?: boolean; filter?: string } & RefScope,
	): StackFrameEntry[];
	searchInScripts(
		query: string,
		options?: {
			scriptId?: string;
			isRegex?: boolean;
			caseSensitive?: boolean;
			width?: number;
		},
	): Promise<Array<{ url: string; line: number; column: number; content: string }>>;
	getConsoleMessages(options?: {
		level?: string;
		since?: number;
		clear?: boolean;
	}): ConsoleMessage[];
	getExceptions(options?: { since?: number }): ExceptionEntry[];

	// ── Mutation ──────────────────────────────────────────────────
	setVariable(
		varName: string,
		value: string,
		options?: { frame?: string } & RefScope,
	): Promise<SetVarResult>;
	setReturnValue(value: string): Promise<{ value: string; type: string }>;
	hotpatch(
		file: string,
		newSource: string,
		options?: { dryRun?: boolean },
	): Promise<{ status: string; callFrames?: unknown[]; exceptionDetails?: unknown }>;

	// ── Blackboxing ───────────────────────────────────────────────
	addBlackbox(patterns: string[]): Promise<string[] | string>;
	listBlackbox(): string[];
	removeBlackbox(patterns: string[]): Promise<string[] | string>;

	// ── DAP-specific (optional, guarded by capabilities) ──────────
	/** Pause as the program exits, with its state alive; requires features.exitPause */
	setExitPause?(enabled: boolean): Promise<void>;
	setFunctionBreakpoint?(
		name: string,
		options?: { condition?: string; hitCount?: number; log?: string; byName?: boolean } & Owned,
	): Promise<FunctionBreakpointResult>;
	getModules?(filter?: string): Promise<ModuleEntry[]>;

	// ── Path mapping (optional, guarded by capabilities) ──────────
	setRemaps?(remaps: [string, string][]): void;
	setSymbolPaths?(paths: string[]): void;
	addRemap?(from: string, to: string): Promise<string>;
	listRemaps?(): Promise<string>;
	clearRemaps?(): Promise<void>;
	addSymbols?(path: string): Promise<string>;
}
