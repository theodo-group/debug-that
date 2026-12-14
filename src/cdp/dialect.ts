import type Protocol from "devtools-protocol/types/protocol.js";
import type { RemoteObject } from "../formatter/values.ts";

export type RuntimeName = "node" | "bun" | "chrome";

/**
 * Why the session is connecting; decides which initial state the dialect must
 * reach. A launched program is held until dbg connects (see startInspected), then
 * paused at entry or let run; an attached one may or may not be held.
 */
export type ConnectIntent =
	| {
			mode: "launch";
			pauseAtEntry: boolean;
			/** Whether the processes the program starts are held for a debugger too */
			holdChildren: boolean;
	  }
	| { mode: "attach" };

/** The slice of session state a dialect may observe while reaching the initial state. */
export interface ConnectTarget {
	isPaused(): boolean;
	readonly pauseInfo: { reason: string; url?: string } | null;
	readonly scripts: ReadonlyMap<string, unknown>;
	/** Resolves on the next stop reported from now on, or once the target is gone */
	nextStop(): Promise<unknown>;
	/**
	 * For a held program about to be released to stop at its entry. Until the
	 * handshake ends, the engine keeps pausing before each new script, so
	 * that the entry can still be taken there: see entryIsNextScript().
	 */
	guardEntry(): Promise<void>;
	/**
	 * The engine's own entry stop came in the runtime's code, not the
	 * program's: the entry is before the program's next script. The session
	 * stops there, and reports it as any other stop of the handshake.
	 */
	entryIsNextScript(): void;
	waitUntilResumed(): Promise<void>;
}

/** Where a breakpoint binds. The session resolves this; the dialect never looks scripts up. */
export type BreakpointTarget =
	/** A loaded script; V8 binds by its url, so the breakpoint survives reloads */
	| { kind: "script"; scriptId: string; url: string }
	/** Exactly this script instance, at the line given (pending breakpoints after source mapping) */
	| { kind: "location"; scriptId: string }
	| { kind: "url"; url: string }
	| { kind: "urlRegex"; pattern: string };

/** What a breakpoint does when hit. Each engine expresses it as natively as it can. */
export interface BreakpointBehavior {
	condition?: string;
	/** Pause from the Nth hit on */
	hitCount?: number;
	/** console.log arguments; log and continue instead of pausing */
	log?: string;
}

export interface BreakpointSpec extends BreakpointBehavior {
	/** 1-based */
	line: number;
	/** Passed through to the protocol unchanged */
	column?: number;
}

export interface BreakpointBinding {
	breakpointId: string;
	location?: { scriptId: string; lineNumber: number; columnNumber?: number };
}

/** A console call in the program, with its arguments as the engine sent them */
export interface ConsoleEvent {
	level: string;
	args: RemoteObject[];
	/** The engine's own rendering, when it sends one (JSC) */
	text?: string;
	url?: string;
	/** 1-based */
	line?: number;
}

/**
 * What a target reports, in one shape whichever engine it is. The session
 * subscribes once, before any domain is enabled, and never reads a raw event.
 */
export interface TargetEvents {
	paused(p: Protocol.Debugger.PausedEvent, hitBreakpoints: string[] | undefined): void;
	resumed(): void;
	scriptParsed(script: { scriptId: string; url: string; sourceMapURL?: string }): void;
	console(message: ConsoleEvent): void;
	/** A logpoint's arguments, sampled as one array by the engine (JSC) */
	logSample(payload: RemoteObject): void;
	exception(details: Protocol.Runtime.ExceptionDetails): void;
	/** The program ran to its end; only the connection keeps the process alive */
	programEnded(): void;
	/** The program's main context went away: its top-level code is done, though the process may live on */
	contextDestroyed(): void;
}

/** The web page a browser's inspector debugs */
export interface PageIdentity {
	title: string;
	url: string;
}

/**
 * Everything that differs between the inspector protocols of the supported
 * runtimes: the engine (V8, JavaScriptCore) and what hosts it (Node.js, Bun,
 * a Chrome page). A dialect is bound to one open inspector socket for its
 * whole life.
 */
export interface InspectorDialect {
	readonly name: RuntimeName;
	/** URL prefix of runtime-internal scripts, e.g. "node:" */
	readonly internalUrlPrefix: string;
	/** The runtime drops inspector messages still queued when the program exits (see ExitStop) */
	readonly dropsMessagesAtExit: boolean;

	/**
	 * Performs the whole handshake on the open socket: enables the protocol
	 * domains, reaches the initial state the intent asks for and applies
	 * runtime defaults. `prepare` runs once the domains are on and before a
	 * held program runs: a program can end as soon as it is released.
	 * Resolves with the target in a settled state.
	 */
	connect(
		target: ConnectTarget,
		intent: ConnectIntent,
		prepare: () => Promise<void>,
	): Promise<void>;

	/** The page behind the socket; null where the target is a process */
	page(): Promise<PageIdentity | null>;

	/** Forwards the target's events in one shape; call before connect, so none is missed. */
	subscribe(events: TargetEvents): void;

	setBreakpoint(target: BreakpointTarget, spec: BreakpointSpec): Promise<BreakpointBinding>;

	/**
	 * While enabled, newly loaded scripts pause before their first statement
	 * (reason "instrumentation"), so breakpoints waiting for them can bind
	 * before they run, including bundles that map to them. V8 does this for ES
	 * modules and classic scripts only; entry breakpoints cover the rest. A
	 * no-op where the engine has none.
	 */
	pauseBeforeNewScripts(enabled: boolean): Promise<void>;

	/**
	 * Pauses whenever this function object is called, with the behavior
	 * evaluated in its frame. Resolves the breakpoint id, or null when the
	 * engine cannot: native functions have no frame to pause in.
	 */
	breakOnFunctionCall(
		functionObjectId: string,
		behavior: BreakpointBehavior,
	): Promise<string | null>;

	/** Pauses on calls of any function whose name matches the regex. Resolves its remover, or null when unsupported. */
	breakOnFunctionName(
		pattern: string,
		behavior: BreakpointBehavior,
	): Promise<(() => Promise<void>) | null>;

	/** 1-based lines in, 1-based lines and columns out */
	getBreakableLocations(
		scriptId: string,
		startLine: number,
		endLine: number,
	): Promise<Array<{ line: number; column: number }>>;

	/** Always answers in the CDP shape, whatever the runtime returns */
	getProperties(
		params: Protocol.Runtime.GetPropertiesRequest,
	): Promise<Protocol.Runtime.GetPropertiesResponse>;

	setBlackboxPatterns(patterns: string[]): Promise<void>;

	/**
	 * How JavaScript running in the target logs to dbg's console only, never
	 * to the program's own output: a logpoint must not change what it prints.
	 */
	jsLogger(): Promise<JsLogger>;
}

/** JavaScript that logs the value of `expression` to dbg only */
export type JsLogger = (expression: string) => string;
