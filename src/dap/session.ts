import { join } from "node:path";
import type { DebugProtocol } from "@vscode/debugprotocol";
import {
	INITIALIZED_TIMEOUT_MS,
	WAIT_MAYBE_PAUSE_TIMEOUT_MS,
	WAIT_PAUSE_TIMEOUT_MS,
} from "../constants.ts";
import { ensureSocketDir, getLogPath } from "../daemon/paths.ts";
import { createLogger, type Logger } from "../logger/index.ts";
import type { Owned, RefTable } from "../refs/ref-table.ts";
import { pidOf } from "../session/attach-target.ts";
import { BaseSession, type WaitForStopOptions } from "../session/base-session.ts";
import type {
	BreakpointListItem,
	PendingConfig,
	RefScope,
	ScopeEntry,
	SessionFeatures,
	SourceMapReport,
	SourceOptions,
} from "../session/session.ts";
import type { LaunchResult, SessionStatus, StateOptions, StateSnapshot } from "../session/types.ts";
import { alreadyAt, UserError } from "../util/user-error.ts";
import { DapClient } from "./client.ts";
import { type CanonicalRuntime, getRuntimeConfig, resolveRuntime } from "./runtimes/index.ts";
import type { DapConnectPlan, DapRuntimeConfig } from "./runtimes/types.ts";

interface DapBreakpointBase extends Owned {
	ref: string;
	condition?: string;
	hitCondition?: string;
	verified: boolean;
}

interface DapFileBreakpoint extends DapBreakpointBase {
	kind: "file";
	dapId?: number;
	file: string;
	line: number;
	actualLine?: number;
}

interface DapFunctionBreakpoint extends DapBreakpointBase {
	kind: "function";
	name: string;
}

type DapBreakpoint = DapFileBreakpoint | DapFunctionBreakpoint;

interface DapStackFrame {
	id: number;
	name: string;
	file?: string;
	line: number;
	column: number;
}

/**
 * Default feature matrix for DAP sessions. Mirrors what a generic DAP
 * adapter supports out of the box (breakpoints, modules, path mapping).
 * Runtime configs override only fields that differ — most should inherit.
 */
const DEFAULT_DAP_FEATURES: SessionFeatures = {
	functionBreakpoints: true,
	logpoints: false,
	hotpatch: false,
	blackboxing: false,
	modules: true,
	restartFrame: false,
	scriptSearch: false,
	sourceMapResolution: false,
	breakableLocations: false,
	setReturnValue: false,
	pathMapping: true,
	symbolLoading: true,
	breakpointToggle: false,
	restart: false,
	exitPause: false,
};

/**
 * DapSession implements the same public interface as CdpSession, but communicates
 * with a DAP debug adapter (e.g. lldb-dap) instead of CDP/V8. This allows debug-that
 * to debug native code (C/C++/Rust via LLDB), Python, Ruby, etc.
 */
export class DapSession extends BaseSession {
	private dap: DapClient | null = null;
	private _runtime: CanonicalRuntime;
	private _runtimeConfig: DapRuntimeConfig;
	private _isAttached = false; // true if session was created via attach (not launch)
	/** The debugged program's own pid, as the adapter reports it or as it was attached by */
	private programPid: number | undefined;
	private _threadId = 1; // Most adapters use thread 1; updated on "stopped" event
	private _stackFrames: DapStackFrame[] = [];
	/**
	 * Text the adapter writes itself for code without a file (the
	 * disassembly of a function without debug info), by the name it shows
	 * in a frame: the number the adapter serves it under.
	 */
	private adapterSources = new Map<string, number>();
	private adapterCapabilities: DebugProtocol.Capabilities = {};
	/** Human-readable description of the current transport (e.g. `tcp(127.0.0.1:5678)`). */
	private _transportDescription: string | null = null;

	// Breakpoints: DAP requires sending ALL breakpoints per file/function at once
	private breakpoints: DapBreakpoint[] = [];

	// Stored config (applied on launch/restart, and immediately if connected+paused)
	private _remaps: [string, string][] = [];
	private _symbolPaths: string[] = [];
	private _sourcePaths: string[] = [];

	// Promise that resolves when the adapter stops (for step/continue/pause)
	private stoppedWaiter: { resolve: () => void; reject: (e: Error) => void } | null = null;
	// Deduplicates concurrent fetchStackTrace calls
	private _stackFetch: { stop: number; promise: Promise<void> } | null = null;
	/** Counts stops, so that a stop announced once its stack is read is still the current one */
	private stopCount = 0;
	/** Whether observers were told the target ended, so they are told once */
	private endAnnounced = false;

	readonly features: SessionFeatures;

	private readonly logger: Logger<"dap">;

	constructor(session: string, runtime: string, options?: { logger?: Logger<"daemon"> }) {
		super(session);
		// Parse via the zod schema: narrows `string` → `CanonicalRuntime` (or
		// throws with the full list of accepted names).
		this._runtime = resolveRuntime(runtime);
		this._runtimeConfig = getRuntimeConfig(this._runtime);
		this.features = { ...DEFAULT_DAP_FEATURES, ...this._runtimeConfig.features };
		ensureSocketDir();
		const rootLogger = options?.logger ?? createLogger(getLogPath(session));
		this.logger = rootLogger.child("dap");
	}

	override applyPendingConfig(config: PendingConfig): void {
		if (config.remaps) {
			this._remaps = [...config.remaps];
		}
		if (config.symbolPaths) {
			this._symbolPaths = [...config.symbolPaths];
		}
	}

	// ── Lifecycle ─────────────────────────────────────────────────────

	async launch(
		command: string[],
		options: { brk?: boolean; port?: number; program?: string; args?: string[] } = {},
	): Promise<LaunchResult> {
		if (this.state !== "idle") {
			throw new Error("Session already has an active debug target");
		}

		const program = options.program ?? command[0] ?? "";
		const programArgs = options.args ?? command.slice(1);
		const plan = this._runtimeConfig.launch({ program, args: programArgs, cwd: process.cwd() });

		// Store source paths for short filename resolution in breakpoints
		if (plan.sourcePaths) {
			this._sourcePaths = plan.sourcePaths;
		}

		const requestArgs: Record<string, unknown> = {
			stopOnEntry: options.brk ?? true,
			...plan.requestArgs,
		};
		// Apply stored source-map remappings
		if (this._remaps.length > 0) {
			requestArgs.sourceMap = this._remaps.map(([from, to]) => [from, to]);
		}
		// Apply stored symbol paths as pre-run commands
		if (this._symbolPaths.length > 0) {
			requestArgs.preRunCommands = this._symbolPaths.map((p) => `add-dsym ${p}`);
		}

		await this.runHandshake(plan, "launch", requestArgs);

		// Wait briefly for a stopped event if stopOnEntry
		if (options.brk !== false) {
			await this.waitUntilStopped();
			if (this.isPaused()) await this.fetchStackTrace();
			if (!this.isPaused()) {
				const errors = this.consoleMessages
					.filter((m) => m.level === "error")
					.map((m) => m.text)
					.join("\n");
				const detail = errors || this.dap?.stderr?.trim();
				const msg = detail
					? `Target exited without stopping:\n${detail}`
					: "Target exited without stopping (stopOnEntry had no effect)";
				throw new Error(msg);
			}
		}

		const result: LaunchResult = {
			pid: this.pid ?? 0,
			wsUrl: this.buildWsUrl(),
			paused: this.isPaused(),
		};

		if (this.pauseInfo) {
			result.pauseInfo = this.pauseInfo;
		}

		this.events.emit("started", undefined);
		return result;
	}

	async attach(target: string): Promise<{ wsUrl: string }> {
		if (this.state !== "idle") {
			throw new Error("Session already has an active debug target");
		}

		if (!this._runtimeConfig.attach) {
			throw new UserError(
				`Runtime "${this._runtime}" does not attach to a running program`,
				`dbg launch --runtime ${this._runtime} <program>`,
			);
		}
		this._isAttached = true;

		this.programPid = pidOf(target) ?? undefined;
		const plan = this._runtimeConfig.attach(target);
		try {
			await this.runHandshake(plan, "attach", plan.requestArgs);
		} catch (err) {
			// Nothing was attached to. An adapter that never got ready answers no goodbye either
			this.forgetAdapter();
			throw plan.ifNotReady && /timed out/i.test(String(err)) ? plan.ifNotReady : err;
		}

		// Wait briefly for initial stop
		await this.waitUntilStopped({ timeoutMs: WAIT_MAYBE_PAUSE_TIMEOUT_MS, throwOnTimeout: false });

		// If we're not paused after waiting, the target is running
		if (this.state === "idle") {
			this.state = "running";
		}

		this.events.emit("started", undefined);
		return { wsUrl: this.buildWsUrl(target) };
	}

	/**
	 * Runs the DAP handshake for a launch or attach: connect transport →
	 * initialize (with the "initialized" listener armed via `waitForEvent`
	 * before the request is sent, so adapters that fire it mid-initialize
	 * can't race us) → send launch/attach (response awaited last, per DAP
	 * spec) → wait for "initialized" event → configurationDone → await
	 * launch/attach response.
	 */
	private async runHandshake(
		plan: DapConnectPlan,
		command: "launch" | "attach",
		requestArgs: Record<string, unknown>,
	): Promise<void> {
		const transport = await plan.connector.connect();
		this.dap = new DapClient(transport, this.logger);
		this.endAnnounced = false;
		this._transportDescription = plan.connector.describe();
		this.setupEventHandlers();

		// Arm the "initialized" waiter BEFORE sending "initialize": debugpy (and
		// some other adapters) emit the event during the initialize round-trip.
		const initialized = this.dap.waitForEvent(
			"initialized",
			plan.readyWithinMs ?? INITIALIZED_TIMEOUT_MS,
		);

		const capabilities = await this.dap.send("initialize", {
			adapterID: this._runtime,
			clientID: "debug-that",
			clientName: "debug-that",
			linesStartAt1: true,
			columnsStartAt1: true,
			pathFormat: "path",
			supportsVariableType: true,
		});
		this.adapterCapabilities = capabilities ?? {};

		// DAP: some adapters defer the launch/attach response until after
		// configurationDone. Fire it now, await the "initialized" event, then
		// configurationDone, then the launch/attach response.
		const commandPromise = this.dap.send(command, requestArgs);
		await initialized;
		await this.dap.send("configurationDone");
		await commandPromise;
	}

	/**
	 * Build the wsUrl exposed to clients. Embeds the transport description
	 * (`tcp(host:port)` or `spawn(cmd)`) so `dbg status` / `dbg sessions` make
	 * clear whether the adapter is owned by us or attached remotely.
	 */
	private buildWsUrl(target?: string): string {
		const base = `dap://${this._runtime}`;
		const suffix = this._transportDescription ? `/${this._transportDescription}` : "";
		const tail = target ? `#${target}` : "";
		return `${base}${suffix}${tail}`;
	}

	/** The program's pid; the adapter's own stands in while it has not said */
	private get pid(): number | undefined {
		return this.programPid ?? this.dap?.pid;
	}

	getStatus(): SessionStatus {
		return {
			session: this.session,
			state: this.state,
			pid: this.dap ? this.pid : undefined,
			wsUrl: this.dap ? this.buildWsUrl() : undefined,
			pauseInfo: this.pauseInfo ?? undefined,
			uptime: Math.floor((Date.now() - this.startTime) / 1000),
			scriptCount: 0,
		};
	}

	async stop(): Promise<void> {
		this.announceEnded({});
		if (this.dap) {
			try {
				// For attached sessions, don't terminate the debuggee
				await this.dap.send("disconnect", { terminateDebuggee: !this._isAttached });
			} catch {
				// Adapter may already be dead
			}
		}
		this.forgetAdapter();
	}

	/** Lets go of the adapter without a word to it, and of all that was known through it */
	private forgetAdapter(): void {
		this.dap?.disconnect();
		this.dap = null;
		this._transportDescription = null;

		this.resetState();
		this._stackFrames = [];
		this._isAttached = false;
		this.programPid = undefined;
		this.breakpoints = [];
		this.notifyBreakpointsChanged();
	}

	// ── Execution control ─────────────────────────────────────────────

	async continue(
		options: WaitForStopOptions = {
			waitForStop: true,
			timeoutMs: WAIT_MAYBE_PAUSE_TIMEOUT_MS,
			throwOnTimeout: false,
		},
	): Promise<void> {
		this.requireConnected();
		this.requirePaused();
		const thread = { threadId: this._threadId };
		await this.resume("continue", thread, options.waitForStop === true ? options : undefined);
	}

	async step(
		mode: "over" | "into" | "out",
		options: WaitForStopOptions = {
			waitForStop: true,
			timeoutMs: WAIT_PAUSE_TIMEOUT_MS,
			throwOnTimeout: true,
		},
	): Promise<void> {
		this.requireConnected();
		this.requirePaused();
		const command = mode === "into" ? "stepIn" : mode === "out" ? "stepOut" : "next";
		const thread = { threadId: this._threadId };
		// Adapters fail this one without a word (lldb-dap: "unknown error")
		if (mode === "out" && this._stackFrames.length === 1) {
			throw new UserError(
				"Nothing to step out to: this is the outermost frame",
				"dbg continue, or dbg step over",
			);
		}
		await this.resume(command, thread, options.waitForStop === false ? undefined : options);
	}

	async pause(): Promise<void> {
		this.requireConnected();
		if (this.state !== "running") {
			throw new Error("Cannot pause: target is not running");
		}

		const waiter = this.waitUntilStopped();
		await this.client.send("pause", { threadId: this._threadId });
		await waiter;
		if (this.isPaused()) await this.fetchStackTrace();
	}

	/**
	 * Sends a request that sets the current thread moving, and waits for its
	 * next stop when asked to. The session counts as running from the moment
	 * the request goes out, so the wait is for a stop that has not happened yet.
	 */
	private async resume(
		command: string,
		args: Record<string, unknown>,
		waitFor?: WaitForStopOptions,
	): Promise<void> {
		const wasPaused = this.state === "paused";
		this.state = "running";
		this.pauseInfo = null;
		this._stackFrames = [];
		this.refs.clearVolatile();
		if (wasPaused) this.events.emit("resumed", undefined);

		const waiter = waitFor ? this.waitUntilStopped(waitFor) : Promise.resolve();
		await this.client.send(command, args);
		await waiter;
		if (this.isPaused()) await this.fetchStackTrace();
	}

	// ── Breakpoints ───────────────────────────────────────────────────

	async setBreakpoint(
		file: string,
		line: number,
		options?: { condition?: string; hitCount?: number; urlRegex?: string; column?: number } & Owned,
	): Promise<{ ref: string; location: { url: string; line: number; column?: number } }> {
		this.requireConnected();

		// Resolve short filenames (e.g. "User.java") to full paths via sourcePaths
		file = this.resolveSourceFile(file);

		// One breakpoint per spot, as on the JavaScript engines
		const holder = this.breakpoints.find(
			(bp) => bp.kind === "file" && bp.file === file && bp.line === line,
		);
		if (holder) throw alreadyAt(holder, file, line);

		const entry: DapFileBreakpoint = {
			kind: "file",
			ref: "", // will be set by RefTable
			file,
			line,
			condition: options?.condition,
			hitCondition: options?.hitCount ? String(options.hitCount) : undefined,
			owner: options?.owner,
			verified: false,
		};

		this.breakpoints.push(entry);

		// Register ref
		const ref = this.refs.addBreakpoint(`dap-bp:${file}:${line}`, {
			kind: "file",
			url: file,
			line,
		});
		entry.ref = ref;

		// Send full set of breakpoints for this file to adapter
		await this.syncFileBreakpoints(file);
		this.notifyBreakpointsChanged();

		return {
			ref,
			location: { url: file, line: entry.actualLine ?? line },
		};
	}

	async removeBreakpoint(ref: string): Promise<void> {
		this.requireConnected();

		const idx = this.breakpoints.findIndex((bp) => bp.ref === ref);
		if (idx === -1) {
			throw new Error(`Unknown breakpoint ref: ${ref}`);
		}
		// biome-ignore lint/style/noNonNullAssertion: idx validated above
		const entry = this.breakpoints[idx]!;
		this.breakpoints.splice(idx, 1);
		this.refs.remove(ref);

		if (entry.kind === "file") {
			await this.syncFileBreakpoints(entry.file);
		} else {
			await this.syncFunctionBreakpoints();
		}
		this.notifyBreakpointsChanged();
	}

	async removeAllBreakpoints(): Promise<void> {
		this.requireConnected();

		const files = new Set(
			this.breakpoints
				.filter((bp): bp is DapFileBreakpoint => bp.kind === "file")
				.map((bp) => bp.file),
		);
		const hadFunctionBps = this.breakpoints.some((bp) => bp.kind === "function");

		this.breakpoints = [];

		// Remove all BP refs
		for (const entry of this.refs.list("BP")) {
			this.refs.remove(entry.ref);
		}

		// Send empty breakpoints for each file
		for (const file of files) {
			await this.client.send("setBreakpoints", {
				source: { path: file },
				breakpoints: [],
			});
		}

		// Clear function breakpoints
		if (hadFunctionBps) {
			await this.client.send("setFunctionBreakpoints", { breakpoints: [] });
		}
		this.notifyBreakpointsChanged();
	}

	/** DAP breakpoints are always bound — the pending filter is ignored. */
	listBreakpoints(_options?: { pending?: boolean }): BreakpointListItem[] {
		return this.breakpoints.map((bp) => {
			const item: BreakpointListItem = {
				ref: bp.ref,
				type: "BP",
				url: bp.kind === "file" ? bp.file : bp.name,
				line: bp.kind === "file" ? (bp.actualLine ?? bp.line) : 0,
			};
			if (bp.kind === "function") item.fn = bp.name;
			if (bp.owner) item.owner = bp.owner;
			if (bp.condition) item.condition = bp.condition;
			const hitCount = bp.hitCondition ? parseInt(bp.hitCondition, 10) : Number.NaN;
			if (!Number.isNaN(hitCount)) item.hitCount = hitCount;
			return item;
		});
	}

	/**
	 * Set a breakpoint on a function by name (e.g. "__assert_rtn", "yoga::Style::operator==").
	 * DAP's setFunctionBreakpoints replaces the full set, so we track and re-send all.
	 */
	async setFunctionBreakpoint(
		name: string,
		options?: { condition?: string; hitCount?: number; log?: string; byName?: boolean } & Owned,
	): Promise<{ ref: string }> {
		this.requireConnected();
		if (options?.log !== undefined) {
			throw new UserError(
				"Function logpoints are only supported on JavaScript targets",
				"break-fn <name> then continue, or a file logpoint",
			);
		}

		const entry: DapFunctionBreakpoint = {
			kind: "function",
			ref: "",
			name,
			condition: options?.condition,
			hitCondition: options?.hitCount ? String(options.hitCount) : undefined,
			owner: options?.owner,
			verified: false,
		};

		this.breakpoints.push(entry);

		const ref = this.refs.addBreakpoint(`dap-fn:${name}`, { kind: "function", fn: name });
		entry.ref = ref;

		await this.syncFunctionBreakpoints();
		this.notifyBreakpointsChanged();
		return { ref };
	}

	private async syncFunctionBreakpoints(): Promise<void> {
		const fnBps = this.breakpoints.filter(
			(bp): bp is DapFunctionBreakpoint => bp.kind === "function",
		);
		const dapBps = fnBps.map((bp) => ({
			name: bp.name,
			condition: bp.condition,
			hitCondition: bp.hitCondition,
		}));

		const body = await this.client.send("setFunctionBreakpoints", {
			breakpoints: dapBps,
		});

		const resultBps = body?.breakpoints ?? [];
		for (let i = 0; i < fnBps.length; i++) {
			const entry = fnBps[i];
			const result = resultBps[i];
			if (entry && result) {
				entry.verified = result.verified ?? false;
			}
		}
	}

	// ── Inspection ────────────────────────────────────────────────────

	async eval(
		expression: string,
		options: { frame?: string; context?: "repl" | "watch" | "hover" } & RefScope = {},
	): Promise<{ ref: string; type: string; value: string; objectId?: string }> {
		this.requireConnected();
		this.requirePaused();
		await this.ensureStack();

		const refs = options.refs ?? this.refs;
		const frameId = this.resolveFrameId(options.frame, refs);

		const body = await this.client.send("evaluate", {
			expression,
			frameId,
			context: options.context ?? "repl",
		});

		const remoteId =
			body.variablesReference > 0 ? String(body.variablesReference) : `eval:${Date.now()}`;
		const ref = refs.addVar(remoteId, expression);

		return {
			ref,
			type: body.type ?? "unknown",
			value: body.result,
			objectId: body.variablesReference > 0 ? String(body.variablesReference) : undefined,
		};
	}

	async getVars(
		options: { frame?: string; names?: string[]; allScopes?: boolean } & RefScope = {},
	): Promise<Array<{ ref: string; name: string; type: string; value: string }>> {
		this.requireConnected();
		this.requirePaused();
		await this.ensureStack();

		const refs = options.refs ?? this.refs;
		const frameId = this.resolveFrameId(options.frame, refs);

		// Get scopes for the frame
		const { scopes } = await this.client.send("scopes", { frameId });

		const result: Array<{ ref: string; name: string; type: string; value: string }> = [];

		// Fetch variables from each non-expensive scope (or all if allScopes)
		const scopesToFetch = options.allScopes
			? scopes
			: scopes.filter((s) => !s.expensive).slice(0, 2); // locals + args typically

		for (const scope of scopesToFetch) {
			const { variables } = await this.client.send("variables", {
				variablesReference: scope.variablesReference,
			});

			for (const v of variables) {
				if (options.names && !options.names.includes(v.name)) continue;

				const remoteId =
					v.variablesReference > 0 ? String(v.variablesReference) : `var:${v.name}:${Date.now()}`;
				const ref = refs.addVar(remoteId, v.name);
				result.push({
					ref,
					name: v.name,
					type: v.type ?? "unknown",
					value: v.value,
				});
			}
		}

		return result;
	}

	async getProps(
		ref: string,
		options: { own?: boolean; internal?: boolean; depth?: number } & RefScope = {},
	): Promise<
		Array<{
			ref?: string;
			name: string;
			type: string;
			value: string;
			isOwn?: boolean;
		}>
	> {
		this.requireConnected();

		const refs = options.refs ?? this.refs;
		const remoteId = refs.resolveId(ref);
		if (!remoteId) {
			throw new Error(`Unknown ref: ${ref}`);
		}

		const variablesReference = parseInt(remoteId, 10);
		if (Number.isNaN(variablesReference) || variablesReference <= 0) {
			return [];
		}

		const { variables } = await this.client.send("variables", { variablesReference });

		return variables.map((v) => {
			const childRemoteId =
				v.variablesReference > 0 ? String(v.variablesReference) : `prop:${v.name}:${Date.now()}`;
			const childRef = v.variablesReference > 0 ? refs.addVar(childRemoteId, v.name) : undefined;
			return {
				ref: childRef,
				name: v.name,
				type: v.type ?? "unknown",
				value: v.value,
				isOwn: true,
			};
		});
	}

	async getScopes(options: { frame?: string } & RefScope = {}): Promise<ScopeEntry[]> {
		this.requireConnected();
		this.requirePaused();
		await this.ensureStack();

		const refs = options.refs ?? this.refs;
		const { scopes } = await this.client.send("scopes", {
			frameId: this.resolveFrameId(options.frame, refs),
		});
		return scopes.map((scope) => ({
			ref: refs.addObject(String(scope.variablesReference), scope.name),
			name: scope.name,
			kind: scope.presentationHint ?? scope.name,
			expensive: scope.expensive,
		}));
	}

	getStack(
		options: { asyncDepth?: number; generated?: boolean; filter?: string } & RefScope = {},
	): Array<{
		ref: string;
		functionName: string;
		file: string;
		line: number;
		column?: number;
	}> {
		// Return cached stack frames from last stopped event
		const refs = options.refs ?? this.refs;
		const frames = this._stackFrames.map((frame) => {
			const ref = refs.addFrame(String(frame.id), frame.name);
			return {
				ref,
				functionName: frame.name,
				file: frame.file ?? "<unknown>",
				line: frame.line,
				column: frame.column > 0 ? frame.column : undefined,
			};
		});

		if (options.filter) {
			const filterLower = options.filter.toLowerCase();
			return frames.filter(
				(f) =>
					f.functionName.toLowerCase().includes(filterLower) ||
					f.file.toLowerCase().includes(filterLower),
			);
		}

		return frames;
	}

	async getSource(options: SourceOptions = {}): Promise<{
		url: string;
		lines: Array<{ line: number; text: string; current?: boolean }>;
	}> {
		// For native debuggers, read source from the filesystem
		const file = options.file ?? this.pauseInfo?.url;
		if (!file) {
			throw new Error("No source file available. Specify a file path.");
		}

		let content: string;
		const sourceReference = this.adapterSources.get(file);
		if (sourceReference !== undefined && this.dap) {
			// No file: what the adapter shows for it, e.g. the function's disassembly
			const body = (await this.dap.send("source", {
				source: { sourceReference },
				sourceReference,
			})) as DebugProtocol.SourceResponse["body"];
			content = body.content;
		} else {
			try {
				content = await Bun.file(file).text();
			} catch {
				throw new UserError(
					`Cannot read source file: ${file}`,
					"dbg stack to see where the program is",
				);
			}
		}

		const allLines = content.split("\n");
		const currentLine = options.at?.line ?? this.pauseInfo?.line;
		const windowSize = options.lines ?? 10;

		let startLine: number;
		let endLine: number;

		if (options.all) {
			startLine = 1;
			endLine = allLines.length;
		} else if (currentLine !== undefined) {
			startLine = Math.max(1, currentLine - windowSize);
			endLine = Math.min(allLines.length, currentLine + windowSize);
		} else {
			startLine = 1;
			endLine = Math.min(allLines.length, windowSize * 2);
		}

		const lines: Array<{ line: number; text: string; current?: boolean }> = [];
		for (let i = startLine; i <= endLine; i++) {
			const lineObj: { line: number; text: string; current?: boolean } = {
				line: i,
				text: allLines[i - 1] ?? "",
			};
			if (currentLine !== undefined && i === currentLine) {
				lineObj.current = true;
			}
			lines.push(lineObj);
		}

		return { url: file, lines };
	}

	async buildState(options: StateOptions = {}): Promise<StateSnapshot> {
		if (this.isPaused()) await this.ensureStack();

		const snapshot: StateSnapshot = {
			status: this.state,
		};

		if (this.state === "paused" && this.pauseInfo) {
			snapshot.reason = this.pauseInfo.reason;
			if (this.pauseInfo.url && this.pauseInfo.line !== undefined) {
				snapshot.location = {
					url: this.pauseInfo.url,
					line: this.pauseInfo.line,
					column: this.pauseInfo.column,
				};
			}
		}

		// Include source code if paused and code not explicitly disabled
		if (this.state === "paused" && options.code !== false) {
			try {
				const source = await this.getSource({ lines: options.lines });
				snapshot.source = source;
			} catch {
				// Source may not be available
			}
		}

		// Include variables if requested or if not compact
		if (this.state === "paused" && (options.vars !== false || !options.compact)) {
			try {
				const vars = await this.getVars({ frame: options.frame, allScopes: options.allScopes });
				snapshot.vars = vars.map((v) => ({
					ref: v.ref,
					name: v.name,
					value: v.value,
					scope: "local",
				}));
			} catch {
				// Variables may not be available
			}
		}

		// Include stack if requested
		if (this.state === "paused" && options.stack !== false) {
			try {
				snapshot.stack = this.getStack();
			} catch {
				// Stack may not be available
			}
		}

		if (options.breakpoints !== false) {
			snapshot.breakpointCount = this.breakpoints.length;
		}

		return snapshot;
	}

	// ── Unsupported methods (throw descriptive errors) ────────────────

	async setLogpoint(
		_file: string,
		_line: number,
		_template: string,
		_options?: { condition?: string; maxEmissions?: number },
	): Promise<{ ref: string; location: { url: string; line: number; column?: number } }> {
		throw new Error(
			"Logpoints are not supported in DAP mode. Use breakpoints with conditions instead.",
		);
	}

	async setExceptionPause(mode: "all" | "uncaught" | "caught" | "none"): Promise<void> {
		this.requireConnected();
		// DAP supports exception breakpoints through setExceptionBreakpoints.
		// Use the adapter's declared exception breakpoint filters if available.
		const available = this.adapterCapabilities.exceptionBreakpointFilters ?? [];
		const filterIds = available.map((f) => f.filter);
		let filters: string[];
		if (mode === "none") {
			filters = [];
		} else if (mode === "all") {
			filters = filterIds; // enable all supported filters
		} else {
			// Best-effort: look for filters containing the mode keyword
			filters = filterIds.filter((id) => id.includes(mode));
			if (filters.length === 0) filters = filterIds; // fallback to all
		}
		await this.client.send("setExceptionBreakpoints", { filters });
	}

	async toggleBreakpoint(_ref: string): Promise<{ ref: string; state: "enabled" | "disabled" }> {
		throw new Error(
			"Breakpoint toggling is not yet supported in DAP mode. Use break-rm and break.",
		);
	}

	async getBreakableLocations(
		_file: string,
		_startLine: number,
		_endLine: number,
	): Promise<Array<{ line: number; column: number }>> {
		throw new Error("Breakable locations are not supported in DAP mode.");
	}

	async hotpatch(
		file: string,
		source: string,
		_options?: { dryRun?: boolean },
	): Promise<{ status: string; callFrames?: unknown[]; exceptionDetails?: unknown }> {
		if (this._runtime !== "java") {
			throw new Error("Hot-patching is only supported for Java in DAP mode.");
		}
		this.requireConnected();
		this.requirePaused();
		await this.ensureStack();

		// Step 1: Prepare — compile .java or stage .class, cache classpath.
		// Done via evaluate to access the debuggee thread for classpath resolution.
		const payload = `__HOTPATCH_PREPARE__${file}\n${source}`;
		const frameId = this.resolveFrameId();
		await this.client.send("evaluate", {
			expression: payload,
			frameId,
			context: "repl",
		});

		// Step 2: Redefine — triggers IHotCodeReplaceProvider.redefineClasses()
		// on the proper framework path (avoids evaluate/redefine deadlock).
		// `redefineClasses` is a Java-vendor extension, not in the DAP spec,
		// so it falls through to the untyped send overload.
		const rawBody = (await this.client.send("redefineClasses", {})) as {
			changedClasses?: string[];
			errorMessage?: string;
		} | null;

		if (rawBody?.errorMessage) {
			throw new Error(rawBody.errorMessage);
		}

		const classes = rawBody?.changedClasses ?? [];
		if (classes.length === 0) {
			throw new Error("No classes were redefined.");
		}

		// Refresh stack and check for obsolete frames (frames in redefined classes)
		this._stackFetch = null; // force refresh
		await this.ensureStack();
		const obsoleteFrames = this._stackFrames.filter((f) =>
			classes.some((cls) => f.name.startsWith(`${cls}.`)),
		);

		let status = `replaced ${classes.length} class(es): ${classes.join(", ")}`;
		if (obsoleteFrames.length > 0) {
			status += `. ${obsoleteFrames.length} obsolete frame(s) — use restart-frame to re-enter with new code`;
		}

		return { status };
	}

	async searchInScripts(
		_query: string,
		_options?: { scriptId?: string; isRegex?: boolean; caseSensitive?: boolean },
	): Promise<Array<{ url: string; line: number; column: number; content: string }>> {
		throw new Error(
			"Script search is not supported in DAP mode. Use your shell to search source files.",
		);
	}

	async setVariable(
		varName: string,
		value: string,
		options: { frame?: string } & RefScope = {},
	): Promise<{ name: string; newValue: string; type: string }> {
		this.requireConnected();
		this.requirePaused();
		await this.ensureStack();

		const frameId = this.resolveFrameId(options.frame, options.refs);
		// Get the scopes to find the variable
		const { scopes } = await this.client.send("scopes", { frameId });

		// Try setting in each scope
		for (const scope of scopes) {
			try {
				const body = await this.client.send("setVariable", {
					variablesReference: scope.variablesReference,
					name: varName,
					value,
				});
				return { name: varName, newValue: body.value, type: body.type ?? "unknown" };
			} catch {
				// Variable not in this scope, try next
			}
		}

		throw new Error(`Variable "${varName}" not found in any scope`);
	}

	async setReturnValue(_value: string): Promise<{ value: string; type: string }> {
		throw new Error("Setting return values is not supported in DAP mode.");
	}

	async restartFrame(frameRef?: string): Promise<{ status: string }> {
		if (this._runtime !== "java") {
			throw new Error("Frame restart is not supported for this runtime.");
		}
		this.requireConnected();
		this.requirePaused();
		await this.ensureStack();

		const frameId = this.resolveFrameId(frameRef);
		// The adapter pops the frame and steps into it again, stopping on its first line
		await this.resume("restartFrame", { frameId }, { throwOnTimeout: true });
		return { status: "restarted" };
	}

	// ── Path remapping & symbol loading (LLDB commands via DAP evaluate) ──

	/**
	 * Execute a debugger command via DAP evaluate (repl context).
	 * Unlike eval(), does not create refs — output is informational text.
	 */
	private async execReplCommand(command: string): Promise<string> {
		this.requireConnected();
		this.requirePaused();
		await this.ensureStack();

		const frameId = this.resolveFrameId();
		const body = await this.client.send("evaluate", {
			expression: command,
			frameId,
			context: "repl",
		});
		return body.result;
	}

	setRemaps(remaps: [string, string][]): void {
		this._remaps = [...remaps];
	}

	setSymbolPaths(paths: string[]): void {
		this._symbolPaths = [...paths];
	}

	private canExecReplCommand(): boolean {
		return this.dap !== null && this.state === "paused";
	}

	async addRemap(from: string, to: string): Promise<string> {
		this._remaps.push([from, to]);
		if (this.canExecReplCommand()) {
			return this.execReplCommand(`settings append target.source-map "${from}" "${to}"`);
		}
		return `Stored remap "${from}" -> "${to}" (will apply on next launch)`;
	}

	async listRemaps(): Promise<string> {
		if (this.canExecReplCommand()) {
			return this.execReplCommand("settings show target.source-map");
		}
		if (this._remaps.length === 0) return "No path remappings configured";
		return this._remaps.map(([from, to]) => `"${from}" -> "${to}"`).join("\n");
	}

	async clearRemaps(): Promise<void> {
		this._remaps = [];
		if (this.canExecReplCommand()) {
			await this.execReplCommand("settings clear target.source-map");
		}
	}

	async addSymbols(path: string): Promise<string> {
		this._symbolPaths.push(path);
		if (this.canExecReplCommand()) {
			const result = await this.execReplCommand(`add-dsym ${path}`);
			// The frames of a pause that stands have files and lines now
			if (this.isPaused()) await this.fetchStackTrace();
			this.events.emit("sourcesChanged", undefined);
			return result || "Symbols loaded (restart recommended for full effect)";
		}
		return `Stored symbol path "${path}" (will apply on next launch)`;
	}

	async runTo(file: string, line: number): Promise<void> {
		this.requireConnected();
		this.requirePaused();

		// Set a temporary breakpoint
		const tempBp = await this.setBreakpoint(file, line);

		try {
			await this.continue({ waitForStop: true, throwOnTimeout: true });
		} finally {
			// Remove the temporary breakpoint regardless of outcome
			try {
				await this.removeBreakpoint(tempBp.ref);
			} catch {
				// Breakpoint may already be gone if process exited
			}
		}
	}

	getScripts(_filter?: string): Array<{ scriptId: string; url: string }> {
		// DAP doesn't have a script list concept like CDP
		return [];
	}

	async getModules(
		filter?: string,
	): Promise<Array<{ id: string; name: string; path?: string; symbolStatus?: string }>> {
		this.requireConnected();

		if (!this.adapterCapabilities.supportsModulesRequest) {
			throw new Error(
				"This debug adapter does not support the modules request.\n  -> The adapter may not report module/symbol information.",
			);
		}

		const body = await this.client.send("modules", { startModule: 0, moduleCount: 0 });
		let modules = body.modules ?? [];

		if (filter) {
			const filterLower = filter.toLowerCase();
			modules = modules.filter(
				(m) =>
					m.name.toLowerCase().includes(filterLower) ||
					(m.path?.toLowerCase().includes(filterLower) ?? false),
			);
		}

		return modules.map((m) => ({
			id: String(m.id),
			name: m.name,
			path: m.path,
			symbolStatus: m.symbolStatus,
		}));
	}

	async addBlackbox(_patterns: string[]): Promise<string[]> {
		throw new Error("Blackboxing is not supported in DAP mode.");
	}

	listBlackbox(): string[] {
		return [];
	}

	async removeBlackbox(_patterns: string[]): Promise<string[]> {
		throw new Error("Blackboxing is not supported in DAP mode.");
	}

	async restart(): Promise<LaunchResult> {
		throw new Error("Restart is not yet supported in DAP mode. Use stop + launch.");
	}

	sourceMapReport(): SourceMapReport {
		return { maps: [] }; // DAP adapters handle source maps internally
	}

	disableSourceMaps(): void {
		// No-op for DAP — adapters handle source maps internally
	}

	async attachSourceMap(): Promise<void> {
		throw new UserError(
			"Source maps apply to Node.js and Bun sessions; this adapter maps sources itself",
			"dbg path-map-add to redirect source paths",
		);
	}

	async prettyPrintScript(): Promise<void> {
		throw new Error("Pretty-printing applies to Node.js and Bun sessions");
	}

	async refreshSourceMaps(): Promise<void> {}

	// ── Private helpers ───────────────────────────────────────────────

	/** Ensure stack frames are loaded if we're paused. */
	private async ensureStack(): Promise<void> {
		if (this.isPaused() && this._stackFrames.length === 0) {
			await this.fetchStackTrace();
		}
	}

	/**
	 * The connected DAP client. Throws if not yet attached / after disconnect.
	 * Use this from any method whose body assumes a live connection — the
	 * getter replaces the old `requireConnected()` + `getDap()` pair.
	 */
	private get client(): DapClient {
		if (!this.dap || !this.dap.connected) {
			throw new Error("Not connected to a debug adapter. Use launch or attach first.");
		}
		return this.dap;
	}

	private requireConnected(): void {
		void this.client;
	}

	private requirePaused(): void {
		if (!this.isPaused()) {
			throw new Error("Target is not paused. Use pause or wait for a breakpoint.");
		}
	}

	private setupEventHandlers(): void {
		const dap = this.client;

		dap.on("stopped", (body: unknown) => {
			const event = body as {
				reason: string;
				threadId?: number;
				description?: string;
				text?: string;
				allThreadsStopped?: boolean;
			};

			this.state = "paused";
			if (event.threadId !== undefined) {
				this._threadId = event.threadId;
			}

			this.pauseInfo = {
				reason: event.reason,
			};
			const stop = ++this.stopCount;

			// Read the stack now, waited on or not: a caller (continue/step/pause)
			// that fetches it after its waiter resolves joins this same fetch
			const stack = this.fetchStackTrace();
			this.stoppedWaiter?.resolve();
			this.stoppedWaiter = null;
			// Observers are told once the stack is there to read
			stack
				.catch(() => {})
				.then(() => {
					if (stop === this.stopCount && this.pauseInfo) this.events.emit("paused", this.pauseInfo);
				});
		});

		dap.on("process", (body: unknown) => {
			const pid = (body as DebugProtocol.ProcessEvent["body"]).systemProcessId;
			if (pid) this.programPid = pid;
		});

		dap.on("continued", (_body: unknown) => {
			const wasRunning = this.state === "running";
			this.state = "running";
			this.pauseInfo = null;
			this._stackFrames = [];
			this.refs.clearVolatile();
			if (!wasRunning) this.events.emit("resumed", undefined);
		});

		dap.on("terminated", (_body: unknown) => {
			this.state = "idle";
			this.pauseInfo = null;
			this._stackFrames = [];
			this.announceEnded({});

			// Resolve any waiting promise — the caller checks isPaused() to
			// distinguish normal completion from unexpected termination.
			this.stoppedWaiter?.resolve();
			this.stoppedWaiter = null;
		});

		dap.on("exited", (body: unknown) => {
			this.state = "idle";
			this.pauseInfo = null;
			const exitCode = (body as { exitCode?: number } | undefined)?.exitCode;
			this.announceEnded(exitCode === undefined ? {} : { exitCode });

			this.stoppedWaiter?.resolve();
			this.stoppedWaiter = null;
		});

		dap.on("output", (body: unknown) => {
			const event = body as {
				category?: string;
				output: string;
				source?: { path?: string };
				line?: number;
			};

			const category = event.category ?? "console";
			if (category === "stdout" || category === "console") {
				this.pushConsoleMessage({
					timestamp: Date.now(),
					level: "log",
					text: event.output.trimEnd(),
					url: event.source?.path,
					line: event.line,
				});
			} else if (category === "stderr") {
				this.pushConsoleMessage({
					timestamp: Date.now(),
					level: "error",
					text: event.output.trimEnd(),
					url: event.source?.path,
					line: event.line,
				});
			}
		});
	}

	private announceEnded(ended: { exitCode?: number }): void {
		if (this.endAnnounced || !this.dap) return;
		this.endAnnounced = true;
		this.events.emit("ended", ended);
	}

	private async fetchStackTrace(): Promise<void> {
		// Deduplicate: a fetch in progress for this same stop is joined; one for an
		// earlier stop is not, its frames are gone
		const stop = this.stopCount;
		if (this._stackFetch?.stop === stop) {
			await this._stackFetch.promise;
			return;
		}
		const promise = this._fetchStackTraceImpl(stop);
		this._stackFetch = { stop, promise };
		try {
			await promise;
		} finally {
			if (this._stackFetch?.promise === promise) this._stackFetch = null;
		}
	}

	private async _fetchStackTraceImpl(stop: number): Promise<void> {
		if (!this.dap || this.state !== "paused") return;

		try {
			const body = await this.dap.send("stackTrace", {
				threadId: this._threadId,
				startFrame: 0,
				levels: 50,
			});
			if (stop !== this.stopCount) return; // Moved on meanwhile

			this._stackFrames = body.stackFrames.map((f) => {
				const file = f.source?.path ?? f.source?.name;
				if (file && f.source?.sourceReference) {
					this.adapterSources.set(file, f.source.sourceReference);
				}
				return { id: f.id, name: f.name, file, line: f.line, column: f.column };
			});

			// Update pauseInfo with top-of-stack location
			const topFrame = this._stackFrames[0];
			if (topFrame && this.pauseInfo) {
				this.pauseInfo.url = topFrame.file;
				this.pauseInfo.line = topFrame.line;
				this.pauseInfo.column = topFrame.column > 0 ? topFrame.column : undefined;
				this.pauseInfo.callFrameCount = this._stackFrames.length;
			}
		} catch {
			// Stack trace may not be available
		}
	}

	private resolveFrameId(frameRef?: string, refs: RefTable = this.refs): number {
		if (!frameRef) {
			// Default to top frame
			const topFrame = this._stackFrames[0];
			if (!topFrame) {
				throw new Error("No stack frames available");
			}
			return topFrame.id;
		}

		const remoteId = refs.resolveId(frameRef);
		if (!remoteId) {
			throw new Error(`Unknown frame ref: ${frameRef}`);
		}
		return parseInt(remoteId, 10);
	}

	private async syncFileBreakpoints(file: string): Promise<void> {
		const entries = this.breakpoints.filter(
			(bp): bp is DapFileBreakpoint => bp.kind === "file" && bp.file === file,
		);

		const dapBreakpoints: DebugProtocol.SourceBreakpoint[] = entries.map((bp) => {
			const sbp: DebugProtocol.SourceBreakpoint = { line: bp.line };
			if (bp.condition) sbp.condition = bp.condition;
			if (bp.hitCondition) sbp.hitCondition = bp.hitCondition;
			return sbp;
		});

		const body = await this.client.send("setBreakpoints", {
			source: { path: file },
			breakpoints: dapBreakpoints,
		});

		// Update entries with actual verified locations
		for (let i = 0; i < entries.length && i < body.breakpoints.length; i++) {
			const bp = body.breakpoints[i];
			const entry = entries[i];
			if (bp && entry) {
				entry.dapId = bp.id;
				entry.verified = bp.verified;
				entry.actualLine = bp.line ?? entry.line;
			}
		}
	}

	/**
	 * Resolve a short filename (e.g. "User.java") to its full path by searching sourcePaths.
	 * If already absolute, returns as-is. If ambiguous, throws with candidate list.
	 */
	private resolveSourceFile(file: string): string {
		// Already a full path — use as-is
		if (file.startsWith("/") || file.includes("/")) return file;
		if (this._sourcePaths.length === 0) return file;

		const matches: string[] = [];
		for (const root of this._sourcePaths) {
			for (const path of new Bun.Glob(`**/${file}`).scanSync(root)) {
				matches.push(join(root, path));
			}
		}

		if (matches.length === 0) return file; // not found — pass through, adapter may resolve
		if (matches.length === 1) return matches[0] ?? file;

		// Ambiguous — show candidates
		const candidates = matches.map((m) => `  ${m}`).join("\n");
		throw new Error(
			`Ambiguous filename "${file}" — ${matches.length} matches found:\n${candidates}\nUse a full path instead.`,
		);
	}

	/**
	 * Create a promise that resolves when the debuggee stops (breakpoint, step complete,
	 * exception, or program exit). Used by continue/step/pause/launch/attach.
	 */
	public waitUntilStopped(options?: WaitForStopOptions): Promise<void> {
		if (this.isPaused()) return Promise.resolve();

		const timeoutMs = options?.timeoutMs ?? WAIT_PAUSE_TIMEOUT_MS;
		const throwOnTimeout = options?.throwOnTimeout ?? false;

		return new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.stoppedWaiter = null;
				if (throwOnTimeout) {
					reject(new Error(`Timed out waiting for stopped event (after ${timeoutMs}ms)`));
				} else {
					resolve();
				}
			}, timeoutMs);

			this.stoppedWaiter = {
				resolve: () => {
					clearTimeout(timer);
					this.stoppedWaiter = null;
					resolve();
				},
				reject: (e: Error) => {
					clearTimeout(timer);
					this.stoppedWaiter = null;
					reject(e);
				},
			};
		});
	}
}
