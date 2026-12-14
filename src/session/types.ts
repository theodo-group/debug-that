// ── Coordinate spaces ────────────────────────────────────────────────
// Source = user-facing (original .ts/.jsx files, 1-based lines/columns)
// Runtime = V8-facing (generated .js files, 1-based lines in this layer,
//           converted to 0-based only at the CDP call boundary)

/** User-facing location in the original source file. Lines and columns are 1-based. */
export interface SourceLocation {
	file: string;
	line: number;
	column?: number;
	/** The file in full, when `file` names it relative to its script ("../src/app.ts") */
	path?: string;
}

/** Runtime location in the generated file. Lines are 1-based (converted to 0-based at CDP boundary). */
export interface RuntimeLocation {
	scriptId: string;
	file: string;
	line: number;
	column?: number;
}

/** Result of resolving source coordinates to runtime coordinates. Carries both spaces. */
export interface ResolvedLocation {
	source: SourceLocation;
	runtime: RuntimeLocation;
}

export interface PauseInfo {
	reason: string;
	scriptId?: string;
	url?: string;
	line?: number;
	column?: number;
	callFrameCount?: number;
	/** Engine breakpoint ids that caused this pause */
	hitBreakpoints?: string[];
	/** The frame the location is of, when not the top one: an exit pause shows the program's frame, not dbg's listener */
	frameIndex?: number;
}

export interface StateOptions {
	vars?: boolean;
	stack?: boolean;
	breakpoints?: boolean;
	code?: boolean;
	compact?: boolean;
	depth?: number;
	lines?: number;
	frame?: string; // @fN ref
	allScopes?: boolean;
	generated?: boolean;
}

export interface StateSnapshot {
	status: string; // "paused" | "running" | "idle"
	/** Still running after a wait of this long was asked for and ran out */
	waitedMs?: number;
	reason?: string;
	location?: { url: string; line: number; column?: number };
	source?: { lines: Array<{ line: number; text: string; current?: boolean; column?: number }> };
	vars?: Array<{ ref: string; name: string; value: string; scope: string }>;
	stack?: Array<{
		ref: string;
		functionName: string;
		file: string;
		line: number;
		column?: number;
		isAsync?: boolean;
	}>;
	breakpointCount?: number;
	lastException?: { text: string; description?: string };
}

export interface ConsoleMessage {
	timestamp: number;
	level: string; // "log" | "warn" | "error" | "info" | "debug" | "trace"
	text: string;
	args?: string[]; // formatted args
	/** As the program printed it, strings without quotes; text when the same */
	printed?: string;
	url?: string;
	line?: number;
}

export interface ExceptionEntry {
	timestamp: number;
	text: string;
	description?: string;
	url?: string;
	line?: number;
	column?: number;
	stackTrace?: string;
}

export interface LaunchResult {
	pid: number;
	wsUrl: string;
	paused: boolean;
	/** As shown: source-mapped, lines and columns counted from 1 */
	pauseInfo?: PauseInfo;
}

export interface AttachResult {
	wsUrl: string;
	/** The process reached, as it describes itself */
	target?: TargetIdentity;
	/** The web page reached, when the target is a browser's */
	page?: { title: string; url: string };
}

export interface TargetIdentity {
	pid: number;
	command: string;
}

export interface SessionStatus {
	session: string;
	state: "idle" | "running" | "paused";
	pid?: number;
	/** The debugged process's command line, when it can tell */
	command?: string;
	/** The debugged web page's address, as it was when attached to */
	page?: string;
	wsUrl?: string;
	/** As shown: source-mapped, lines and columns counted from 1 */
	pauseInfo?: PauseInfo;
	uptime: number;
	scriptCount: number;
	lastException?: { text: string; description?: string };
	/**
	 * The processes the debugged one started: each can be attached to, in a
	 * session of its own. Filled in by `dbg status`, not by the session.
	 */
	children?: { pid: number; command: string }[];
	/** Unix socket path where the daemon serves DAP for IDE frontends (VS Code). */
	dapSocket?: string;
	/** Whether an IDE frontend is currently connected to the DAP socket. */
	ideConnected?: boolean;
	/** Where the session was started: an editor follows the sessions started in its folders */
	cwd?: string;
}
