import type Protocol from "devtools-protocol/types/protocol.js";
import { z } from "zod";
import {
	MAX_SOURCE_LINE_SLIDE,
	STATE_WAIT_TIMEOUT_MS,
	WAIT_PAUSE_TIMEOUT_MS,
} from "../constants.ts";
import { ensureSocketDir, getLogPath } from "../daemon/paths.ts";
import { fromShortPath } from "../formatter/path.ts";
import type { RemoteObject } from "../formatter/values.ts";
import { formatValue } from "../formatter/values.ts";
import { createLogger, type Logger } from "../logger/index.ts";
import type { Owned, RefTable } from "../refs/ref-table.ts";
import { pidOf } from "../session/attach-target.ts";
import { BaseSession } from "../session/base-session.ts";
import type {
	BreakpointListItem,
	BreakpointResult,
	EvalResult,
	FunctionBreakpointResult,
	RefScope,
	ScopeEntry,
	SessionFeatures,
	SourceMapReport,
	SourceOptions,
	SourceResult,
} from "../session/session.ts";
import type {
	AttachResult,
	ExceptionEntry,
	LaunchResult,
	PauseInfo,
	ResolvedLocation,
	SessionStatus,
	SourceLocation,
	StateOptions,
	StateSnapshot,
	TargetIdentity,
} from "../session/types.ts";
import { SourceMapResolver } from "../sourcemap/resolver.ts";
import { UserError } from "../util/user-error.ts";
import { inspectorPortOf } from "./attach-pid.ts";
import { type CdpClient, ConnectionClosedError } from "./client.ts";
import type { ConnectIntent, InspectorDialect, PageIdentity, RuntimeName } from "./dialect.ts";
import { openInspector } from "./dialects/index.ts";
import { type Evaluated, evaluateValue } from "./evaluate.ts";
import { ExitStop } from "./exit-stop.ts";
import { type FunctionBreakpointOptions, FunctionBreakpoints } from "./function-breakpoints.ts";
import { type InspectedProcess, startInspected } from "./launcher.ts";
import { classifyPause } from "./pause-classifier.ts";
import { PendingBreakpoints } from "./pending-breakpoints.ts";
import {
	addBlackbox as addBlackboxImpl,
	listBlackbox as listBlackboxImpl,
	removeBlackbox as removeBlackboxImpl,
} from "./session-blackbox.ts";
import {
	type DisabledBreakpoint,
	getBreakableLocations as getBreakableLocationsImpl,
	listBreakpoints as listBreakpointsImpl,
	removeAllBreakpoints as removeAllBreakpointsImpl,
	removeBreakpoint as removeBreakpointImpl,
	resumeBreakpoints,
	setBreakpoint as setBreakpointImpl,
	setExceptionPause as setExceptionPauseImpl,
	setLogpoint as setLogpointImpl,
	suspendBreakpoints,
	toggleBreakpoint as toggleBreakpointImpl,
} from "./session-breakpoints.ts";
import {
	continueExecution,
	pauseExecution,
	restartFrameExecution,
	runToLocation,
	stepExecution,
} from "./session-execution.ts";
import {
	evalExpression,
	getProps as getPropsImpl,
	getScopes as getScopesImpl,
	getScripts as getScriptsImpl,
	getSource as getSourceImpl,
	getStack as getStackImpl,
	getVars as getVarsImpl,
	searchInScripts as searchInScriptsImpl,
} from "./session-inspection.ts";
import {
	hotpatch as hotpatchImpl,
	setReturnValue as setReturnValueImpl,
	setVariable as setVariableImpl,
} from "./session-mutation.ts";
import { buildState as buildStateImpl } from "./session-state.ts";

export interface ScriptInfo {
	scriptId: string;
	url: string;
	sourceMapURL?: string;
}

export class CdpSession extends BaseSession {
	cdp: CdpClient | null = null;
	readonly sourceMapResolver = new SourceMapResolver((scriptId) => this.scriptSource(scriptId));
	childProcess: InspectedProcess | null = null;
	pausedCallFrames: Protocol.Debugger.CallFrame[] = [];
	scripts: Map<string, ScriptInfo> = new Map();
	wsUrl: string | null = null;
	/** Who answered at wsUrl: the process dbg launched, or the one an attach reached */
	targetIdentity: TargetIdentity | null = null;
	/** The page attached to, when the target is one and not a process */
	private page: PageIdentity | null = null;
	onProcessExit: Set<() => void> = new Set();
	blackboxPatterns: string[] = [];
	disabledBreakpoints: Map<string, DisabledBreakpoint> = new Map();
	private _stateWaiters: Array<{
		target: "idle" | "running" | "paused";
		resolve: () => void;
	}> = [];
	/** Counts reported pauses, so a wait can tell a new pause from the one it started in */
	private pauseCount = 0;
	/** Called on every state change, including the process going away */
	private stateListeners = new Set<() => void>();
	/** Breakpoints on files not loaded yet, and the guards that let them bind in time */
	readonly pending: PendingBreakpoints;
	/** The program's last moment: resumed through, or a pause for `catch exit` */
	readonly exitStop = new ExitStop();
	/** Logpoint samples (JSC), shown in the order they came */
	private probedLogs: Promise<void> = Promise.resolve();
	/** A step or pause that was sent, or the entry pause a handshake reaches, not stopped yet */
	stopRequested: "step" | "pause" | "entry" | null = null;
	/** See ConnectTarget.guardEntry() */
	guardsEntry = false;
	/** See ConnectTarget.entryIsNextScript() */
	private entryAtNextScript = false;
	launchCommand: string[] | null = null;
	readonly functionBreakpoints = new FunctionBreakpoints(this);
	launchOptions: { brk?: boolean; port?: number; children?: boolean } | null = null;
	/** Whether observers were told the target ended, so they are told once */
	private endAnnounced = false;
	/** Connecting: the stops and resumes that bring the program to its entry are not told to observers */
	private handshaking = false;
	/** Settles when the restart under way has its next run; null when none is */
	private restarting: Promise<void> | null = null;
	/** The launched process's exit code, once it exited */
	private exitCode: number | undefined;
	private _dialect: InspectorDialect | null = null;
	private log: Logger<"session">;
	private cdpLog: Logger<"cdp">;

	readonly features: SessionFeatures = {
		functionBreakpoints: true,
		logpoints: true,
		hotpatch: true,
		blackboxing: true,
		modules: false,
		restartFrame: true,
		scriptSearch: true,
		sourceMapResolution: true,
		breakableLocations: true,
		setReturnValue: true,
		pathMapping: false,
		symbolLoading: false,
		breakpointToggle: true,
		restart: true,
		exitPause: true,
	};

	/** Every map, or the one of the script `file` names, as a source or as the script itself */
	sourceMapReport(file?: string): SourceMapReport {
		if (!file) return { maps: this.sourceMapResolver.getAllInfos() };
		const scriptId =
			this.sourceMapResolver.findScriptForSource(file)?.scriptId ?? this.scriptIdOf(file);
		const info = scriptId ? this.sourceMapResolver.getInfo(scriptId) : null;
		return { maps: info ? [info] : [] };
	}

	disableSourceMaps(): void {
		this.sourceMapResolver.setDisabled(true);
	}

	/**
	 * Pairs the map file with the script `file` names, for this run and after
	 * a restart; the file is read again as it changes. Binds the breakpoints
	 * that waited for the map to name their file.
	 */
	async attachSourceMap(file: string, mapPath: string): Promise<void> {
		const url = this.scriptUrlOf(file);
		await this.rebindAfterMapChange(await this.sourceMapResolver.attachFile(url, mapPath));
	}

	/**
	 * Shows the script `file` names formatted from now on, as its original
	 * source `<name>.pretty.<ext>`: positions translate to it and breakpoints
	 * set in it translate back.
	 */
	async prettyPrintScript(file: string): Promise<void> {
		const url = this.scriptUrlOf(file);
		await this.rebindAfterMapChange(await this.sourceMapResolver.prettyPrint(url));
	}

	/** Picks up the paired map files written since the last command */
	async refreshSourceMaps(): Promise<void> {
		await this.rebindAfterMapChange(this.sourceMapResolver.refresh());
	}

	private scriptUrlOf(file: string): string {
		const url = this.findScriptUrl(file);
		if (!url) throw new UserError(`No loaded script matches ${file}`, `dbg scripts to list them`);
		return url;
	}

	private scriptIdOf(file: string): string | undefined {
		const url = this.findScriptUrl(file);
		return url ? this.findScriptIdByUrl(url) : undefined;
	}

	private async rebindAfterMapChange(scriptIds: string[]): Promise<void> {
		for (const scriptId of scriptIds) await this.pending.mapChanged(scriptId);
		if (scriptIds.length > 0) this.events.emit("sourcesChanged", undefined);
	}

	/** The text of a script as the engine holds it */
	async scriptSource(scriptId: string): Promise<string> {
		if (!this.cdp) throw new Error("No active debug session");
		const { scriptSource } = await this.cdp.send("Debugger.getScriptSource", { scriptId });
		return scriptSource;
	}

	/** Runtime forced via --runtime; skips probing on attach */
	private readonly runtimeHint: RuntimeName | undefined;

	constructor(session: string, options?: { logger?: Logger<"daemon">; runtime?: RuntimeName }) {
		super(session);
		ensureSocketDir();
		const rootLogger = options?.logger ?? createLogger(getLogPath(session));
		this.log = rootLogger.child("session");
		this.cdpLog = rootLogger.child("cdp");
		this.runtimeHint = options?.runtime;
		this.pending = new PendingBreakpoints(this, this.log);
	}

	get runtime(): RuntimeName | "unknown" {
		return this._dialect?.name ?? this.runtimeHint ?? "unknown";
	}

	/** Protocol strategy of the connected runtime */
	get dialect(): InspectorDialect {
		if (!this._dialect) throw new Error("No active debug session");
		return this._dialect;
	}

	// ── Session lifecycle ─────────────────────────────────────────────

	async launch(
		command: string[],
		options: { brk?: boolean; port?: number; children?: boolean } = {},
	): Promise<LaunchResult> {
		if (this.state !== "idle") {
			throw new UserError("Session already has a live target", "dbg stop, then launch again");
		}

		if (command.length === 0) {
			throw new Error("Command array must not be empty");
		}

		this.launchCommand = command;
		this.launchOptions = options;

		const brk = options.brk ?? true;
		const { proc, wsUrl, runtime } = await startInspected(command, {
			runtime: this.runtimeHint,
			port: options.port,
			holdChildren: options.children ?? false,
			log: this.log,
		}).catch((err: Error) => {
			this.log.error("inspector.failed", { error: err.message });
			throw err;
		});
		this.childProcess = proc;
		this.monitorProcessExit(proc);
		this.wsUrl = wsUrl;
		this.targetIdentity = { pid: proc.pid, command: command.join(" ") };

		await this.connect(wsUrl, runtime, {
			mode: "launch",
			pauseAtEntry: brk,
			holdChildren: options.children ?? false,
		});

		const result: LaunchResult = {
			pid: proc.pid,
			wsUrl,
			paused: this.sessionState === "paused",
		};

		const pauseInfo = this.displayedPauseInfo();
		if (pauseInfo) result.pauseInfo = pauseInfo;

		this.events.emit("started", undefined);
		return result;
	}

	async attach(target: string): Promise<AttachResult> {
		if (this.state !== "idle" && !this.cdp) {
			throw new UserError("Session already has a live target", "dbg stop, then attach again");
		}

		let wsUrl: string;

		if (target.startsWith("ws://") || target.startsWith("wss://")) {
			wsUrl = target;
		} else {
			const pid = pidOf(target);
			if (pid === null && !/^\d+$/.test(target)) {
				throw new UserError(
					`Invalid attach target: "${target}"`,
					"dbg attach <port>, pid:<pid> or <ws:// URL>",
				);
			}
			// A process started without --inspect opens its inspector when asked
			const port = pid === null ? Number(target) : await inspectorPortOf(pid);
			wsUrl = await this.discoverWsUrl(port);
		}

		this.wsUrl = wsUrl;
		await this.connect(wsUrl, this.runtimeHint, { mode: "attach" });
		this.targetIdentity = await this.identifyTarget();
		this.page = await this.dialect.page().catch(() => null);
		await this.changingBreakpoints(() => this.functionBreakpoints.adoptLeftovers());

		this.events.emit("started", undefined);
		return { wsUrl, target: this.targetIdentity ?? undefined, page: this.page ?? undefined };
	}

	/** Any process can hold a port, including a stale one; only the target can say who it is. */
	private async identifyTarget(): Promise<TargetIdentity | null> {
		if (!this.cdp) return null;
		const value = await evaluateValue(this.cdp, IDENTIFY_TARGET).catch(() => undefined);
		return isTargetIdentity(value) ? { pid: value.pid, command: value.command } : null;
	}

	getStatus(): SessionStatus {
		const status: SessionStatus = {
			session: this.session,
			state: this.state,
			uptime: Math.floor((Date.now() - this.startTime) / 1000),
			scriptCount: this.scripts.size,
		};

		if (this.targetIdentity) {
			status.pid = this.targetIdentity.pid;
			status.command = this.targetIdentity.command;
		}

		if (this.page) status.page = this.page.url;

		if (this.wsUrl) {
			status.wsUrl = this.wsUrl;
		}

		const pauseInfo = this.displayedPauseInfo();
		if (pauseInfo) status.pauseInfo = pauseInfo;

		if (this.state === "idle" && this.exceptionEntries.length > 0) {
			const last = this.exceptionEntries.at(-1);
			if (last) status.lastException = { text: last.text, description: last.description };
		}

		return status;
	}

	/** The pause as shown: source-mapped, with lines and columns counted from 1 */
	private displayedPauseInfo(): PauseInfo | undefined {
		if (!this.pauseInfo) return undefined;
		const { scriptId, line, column } = this.pauseInfo;
		const shown: PauseInfo = {
			...this.pauseInfo,
			line: line === undefined ? undefined : line + 1,
			column: column === undefined ? undefined : column + 1,
		};
		const resolved =
			scriptId && line !== undefined ? this.resolveToSource(scriptId, line + 1, column ?? 0) : null;
		if (resolved) {
			shown.url = resolved.file;
			shown.line = resolved.line;
			shown.column = resolved.column ?? shown.column;
		}
		return shown;
	}

	async stop(): Promise<void> {
		this.announceEnded();
		await this.dropTarget();
		this.notifyBreakpointsChanged();
	}

	/** Disconnects from the target and ends it if launched; a restart keeps the breakpoints for its next run */
	private async dropTarget(options: { keepBreakpoints?: boolean } = {}): Promise<void> {
		if (this.cdp) {
			await this.functionBreakpoints.detach();
			this.cdp.disconnect();
			this.cdp = null;
			this._dialect = null;
		}

		if (this.childProcess) {
			try {
				this.childProcess.kill();
			} catch {
				// Process may already be dead
			}
			this.childProcess = null;
		}

		if (options.keepBreakpoints) suspendBreakpoints(this);
		else this.disabledBreakpoints.clear();
		this.resetState(options);
		this._notifyStateWaiters();
		this.wsUrl = null;
		this.targetIdentity = null;
		this.page = null;
		this.scripts.clear();
		this.pending.reset();
		this.stopRequested = null;
		this.sourceMapResolver.clear();
	}

	async restart(options: { brk?: boolean } = {}): Promise<LaunchResult> {
		if (!this.launchCommand) {
			throw new UserError("No previous launch to restart", "dbg launch <command>");
		}
		const command = this.launchCommand;
		const launchOptions = this.launchOptions ?? {};
		const wasPaused = this.state === "paused";
		const restarted = Promise.withResolvers<void>();
		this.restarting = restarted.promise;
		try {
			// Not an end to observers: the old run's last signs are not announced as one
			this.endAnnounced = true;
			await this.dropTarget({ keepBreakpoints: true });
			if (wasPaused) this.events.emit("resumed", undefined);
			return await this.launch(command, { ...launchOptions, ...options });
		} catch (err) {
			// No next run: what was kept for it goes, and observers are told it ended
			this.refs.clearAll();
			this.disabledBreakpoints.clear();
			this.events.emit("ended", {});
			throw err;
		} finally {
			this.launchOptions = launchOptions;
			this.restarting = null;
			restarted.resolve();
			this.notifyBreakpointsChanged();
		}
	}

	get sessionState(): "idle" | "running" | "paused" {
		return this.state;
	}

	/**
	 * Waits until the session reaches the target state (event-driven, no polling).
	 * Resolves immediately if already in the target state.
	 */
	waitForState(
		target: "idle" | "running" | "paused",
		timeoutMs = STATE_WAIT_TIMEOUT_MS,
	): Promise<void> {
		if (this.state === target) return this.pending.settled();
		return new Promise<void>((resolve, reject) => {
			const waiter = { target, resolve };
			this._stateWaiters.push(waiter);
			const timer = setTimeout(() => {
				const idx = this._stateWaiters.indexOf(waiter);
				if (idx !== -1) this._stateWaiters.splice(idx, 1);
				reject(new Error(`Timed out waiting for state=${target}, current=${this.state}`));
			}, timeoutMs);
			// Prevent timer from keeping the process alive
			if (timer.unref) timer.unref();
			const origResolve = waiter.resolve;
			waiter.resolve = () => {
				clearTimeout(timer);
				// The breakpoints the scripts of this state brought are bound first,
				// so the caller sees them bound
				this.pending.settled().then(origResolve);
			};
		});
	}

	private _notifyStateWaiters(): void {
		for (const listener of this.stateListeners) listener();
		const pending = this._stateWaiters;
		this._stateWaiters = [];
		for (const w of pending) {
			if (w.target === this.state) {
				w.resolve();
			} else {
				this._stateWaiters.push(w);
			}
		}
	}

	get targetPid(): number | null {
		return this.childProcess?.pid ?? null;
	}

	// ── Delegated methods ─────────────────────────────────────────────

	// State snapshot
	async buildState(options: StateOptions = {}): Promise<StateSnapshot> {
		return buildStateImpl(this, options);
	}

	// Breakpoints
	async setBreakpoint(
		file: string,
		line: number,
		options?: { condition?: string; hitCount?: number; urlRegex?: string; column?: number } & Owned,
	): Promise<BreakpointResult> {
		return this.changingBreakpoints(() => setBreakpointImpl(this, file, line, options));
	}

	async removeBreakpoint(ref: string): Promise<void> {
		return this.changingBreakpoints(() => removeBreakpointImpl(this, ref));
	}

	async removeAllBreakpoints(): Promise<void> {
		return this.changingBreakpoints(() => removeAllBreakpointsImpl(this));
	}

	listBreakpoints(options?: { pending?: boolean }): BreakpointListItem[] {
		return listBreakpointsImpl(this, options);
	}

	async toggleBreakpoint(ref: string): Promise<{ ref: string; state: "enabled" | "disabled" }> {
		return this.changingBreakpoints(() => toggleBreakpointImpl(this, ref));
	}

	async getBreakableLocations(
		file: string,
		startLine: number,
		endLine: number,
	): Promise<Array<{ line: number; column: number }>> {
		return getBreakableLocationsImpl(this, file, startLine, endLine);
	}

	async setLogpoint(
		file: string,
		line: number,
		template: string,
		options?: { condition?: string; maxEmissions?: number } & Owned,
	): Promise<BreakpointResult> {
		return this.changingBreakpoints(() => setLogpointImpl(this, file, line, template, options));
	}

	async setExceptionPause(mode: "all" | "uncaught" | "caught" | "none"): Promise<void> {
		return setExceptionPauseImpl(this, mode);
	}

	async setExitPause(enabled: boolean): Promise<void> {
		this.exitStop.wanted = enabled;
		if (enabled && this.cdp) await this.exitStop.install(this.cdp);
	}

	// Inspection
	async eval(
		expression: string,
		options: {
			frame?: string;
			awaitPromise?: boolean;
			throwOnSideEffect?: boolean;
			timeout?: number;
			global?: boolean;
			full?: boolean;
		} & RefScope = {},
	): Promise<EvalResult> {
		return evalExpression(this, expression, options);
	}

	async getVars(
		options: { frame?: string; names?: string[]; allScopes?: boolean } & RefScope = {},
	): Promise<Array<{ ref: string; name: string; type: string; value: string }>> {
		return getVarsImpl(this, options);
	}

	async getProps(
		ref: string,
		options: {
			own?: boolean;
			internal?: boolean;
			depth?: number;
		} & RefScope = {},
	): Promise<
		Array<{
			ref?: string;
			name: string;
			type: string;
			value: string;
			isOwn?: boolean;
			isAccessor?: boolean;
		}>
	> {
		return getPropsImpl(this, ref, options);
	}

	async getScopes(options: { frame?: string } & RefScope = {}): Promise<ScopeEntry[]> {
		return getScopesImpl(this, options);
	}

	async getSource(options: SourceOptions = {}): Promise<SourceResult> {
		return getSourceImpl(this, options);
	}

	getScripts(filter?: string): Array<{ scriptId: string; url: string; sourceMapURL?: string }> {
		return getScriptsImpl(this, filter);
	}

	getStack(
		options: { asyncDepth?: number; generated?: boolean; filter?: string } & RefScope = {},
	): Array<{
		ref: string;
		functionName: string;
		file: string;
		line: number;
		column?: number;
		isAsync?: boolean;
	}> {
		return getStackImpl(this, options);
	}

	async searchInScripts(
		query: string,
		options: {
			scriptId?: string;
			isRegex?: boolean;
			caseSensitive?: boolean;
		} = {},
	): Promise<Array<{ url: string; line: number; column: number; content: string }>> {
		return searchInScriptsImpl(this, query, options);
	}

	// Mutation
	async setVariable(
		varName: string,
		value: string,
		options: { frame?: string } & RefScope = {},
	): Promise<{ name: string; oldValue?: string; newValue: string; type: string }> {
		return setVariableImpl(this, varName, value, options);
	}

	async setReturnValue(value: string): Promise<{ value: string; type: string }> {
		return setReturnValueImpl(this, value);
	}

	async hotpatch(
		file: string,
		newSource: string,
		options: { dryRun?: boolean } = {},
	): Promise<{ status: string; callFrames?: unknown[]; exceptionDetails?: unknown }> {
		return hotpatchImpl(this, file, newSource, options);
	}

	// Execution control
	async continue(): Promise<void> {
		return continueExecution(this);
	}

	async step(mode: "over" | "into" | "out"): Promise<void> {
		return stepExecution(this, mode);
	}

	async pause(): Promise<void> {
		return pauseExecution(this);
	}

	async runTo(file: string, line: number): Promise<void> {
		return runToLocation(this, file, line);
	}

	async setFunctionBreakpoint(
		target: string,
		options?: FunctionBreakpointOptions,
	): Promise<FunctionBreakpointResult> {
		return this.changingBreakpoints(() => this.functionBreakpoints.set(target, options));
	}

	async restartFrame(frameRef?: string): Promise<{ status: string }> {
		return restartFrameExecution(this, frameRef);
	}

	// Blackboxing
	async addBlackbox(patterns: string[]): Promise<string[]> {
		return addBlackboxImpl(this, patterns);
	}

	listBlackbox(): string[] {
		return listBlackboxImpl(this);
	}

	async removeBlackbox(patterns: string[]): Promise<string[]> {
		return removeBlackboxImpl(this, patterns);
	}

	// ── Public helpers (used by extracted modules) ─────────────────────

	processEvalResult(result: Evaluated, expression: string, refs: RefTable = this.refs): EvalResult {
		const evalResult = result.result;
		const exceptionDetails =
			result.exceptionDetails ??
			(result.wasThrown ? { exception: result.result, text: "Uncaught" } : undefined);

		if (exceptionDetails) {
			const exception = exceptionDetails.exception;
			const errorText = exception
				? formatValue(exception)
				: (exceptionDetails.text ?? "Evaluation error");
			throw new Error(errorText);
		}

		if (!evalResult) {
			throw new Error("No result from evaluation");
		}

		const remoteId = (evalResult.objectId as string) ?? `eval:${Date.now()}`;
		const ref = refs.addVar(remoteId, expression);
		const resultData: {
			ref: string;
			type: string;
			value: string;
			objectId?: string;
		} = {
			ref,
			type: evalResult.type,
			value: formatValue(evalResult),
		};
		if (evalResult.objectId) {
			resultData.objectId = evalResult.objectId;
		}
		return resultData;
	}

	findScriptUrl(shown: string): string | null {
		const file = fromShortPath(shown);
		// Try exact suffix match first
		for (const script of this.scripts.values()) {
			if (script.url?.endsWith(file)) {
				return script.url;
			}
		}
		// Try matching after stripping file:// prefix
		for (const script of this.scripts.values()) {
			if (!script.url) continue;
			const stripped = script.url.startsWith("file://") ? script.url.slice(7) : script.url;
			if (stripped.endsWith(file)) {
				return script.url;
			}
		}
		// Try matching just the basename
		const needle = file.includes("/") ? file : `/${file}`;
		for (const script of this.scripts.values()) {
			if (!script.url) continue;
			const stripped = script.url.startsWith("file://") ? script.url.slice(7) : script.url;
			if (stripped.endsWith(needle)) {
				return script.url;
			}
		}
		// Fallback: try source map resolver for .ts files etc.
		const smMatch = this.sourceMapResolver.findScriptForSource(file);
		if (smMatch) {
			return smMatch.url;
		}
		return null;
	}

	/** The URL of a loaded script */
	scriptUrl(scriptId: string): string | undefined {
		return this.scripts.get(scriptId)?.url;
	}

	/** Find the scriptId for a given URL (exact match). */
	findScriptIdByUrl(url: string): string | undefined {
		for (const [sid, info] of this.scripts) {
			if (info.url === url) return sid;
		}
		return undefined;
	}

	/**
	 * Resolves once the engine reports execution resumed, or the target is gone.
	 * The reply to a resume command can arrive before that event, and until
	 * then the session still looks paused.
	 */
	waitUntilResumed(): Promise<void> {
		return new Promise<void>((resolve) => {
			const done = () => {
				this.onProcessExit.delete(done);
				resolve();
			};
			if (!this.cdp) return done();
			this.onProcessExit.add(done);
			this.cdp.waitFor("Debugger.resumed", { timeoutMs: WAIT_PAUSE_TIMEOUT_MS }).then(done, done);
		});
	}

	async waitUntilStopped(timeoutMs = Number.POSITIVE_INFINITY): Promise<boolean> {
		const stopped = () => this.state !== "running" || !this.cdp;
		return stopped() || this.onceState(stopped, timeoutMs);
	}

	/**
	 * Resolves on the next stop reported from now on, or once the target is
	 * gone; our own entry pauses do not count. For a command about to be sent
	 * to a paused program, where "stopped" would already hold: asked before
	 * the command, its stop cannot be missed.
	 */
	nextStop(timeoutMs = Number.POSITIVE_INFINITY): Promise<boolean> {
		const stops = this.pauseCount;
		return this.onceState(
			() => this.pauseCount > stops || this.state === "idle" || !this.cdp,
			timeoutMs,
		);
	}

	async guardEntry(): Promise<void> {
		this.guardsEntry = true;
		await this.pending.guard();
	}

	entryIsNextScript(): void {
		this.entryAtNextScript = true;
	}

	/**
	 * The program runs: because the engine says so, or because the command
	 * that sets it running is going out. The session does not wait to be
	 * told (JSC does not say it of a step that stops again), so its state is
	 * never a pause that is already over.
	 */
	nowRunning(): void {
		if (this.state === "running") return;
		this.state = "running";
		this.pauseInfo = null;
		this.pausedCallFrames = [];
		this.refs.clearVolatile();
		this._notifyStateWaiters();
		if (!this.handshaking) this.events.emit("resumed", undefined);
	}

	/** True once the condition holds at a change of state, false if it did not within timeoutMs */
	private onceState(holds: () => boolean, timeoutMs: number): Promise<boolean> {
		return new Promise<boolean>((resolve) => {
			const finish = (held: boolean) => {
				clearTimeout(timer);
				this.stateListeners.delete(onChange);
				resolve(held);
			};
			const onChange = () => {
				if (holds()) finish(true);
			};
			const timer = Number.isFinite(timeoutMs)
				? setTimeout(() => finish(false), timeoutMs)
				: undefined;
			this.stateListeners.add(onChange);
		});
	}

	/**
	 * Translate source coordinates (user-facing, 1-based) to runtime coordinates.
	 * Returns both coordinate spaces if a source map mapping exists, or null
	 * if no mapping is found (caller should use the original coordinates as-is).
	 */
	resolveToRuntime(file: string, line: number, column = 0): ResolvedLocation | null {
		let generated = this.sourceMapResolver.toGenerated(file, line, column);
		// A source line the compiler left nothing for (a type, a comment): the
		// next line with code takes its place, as engines do in plain code
		if (!generated && this.isMappedSource(file)) {
			for (let below = 1; below <= MAX_SOURCE_LINE_SLIDE && !generated; below++) {
				generated = this.sourceMapResolver.toGenerated(file, line + below, 0);
				if (generated) {
					line += below;
					column = 0;
				}
			}
		}
		if (!generated) return null;
		const scriptInfo = this.scripts.get(generated.scriptId);
		return {
			source: { file, line, column },
			runtime: {
				scriptId: generated.scriptId,
				file: scriptInfo?.url ?? file,
				line: generated.line,
				column: generated.column,
			},
		};
	}

	/** Whether the file is known only as a source of a loaded script's map, not as a script */
	isMappedSource(file: string): boolean {
		return this.sourceMapResolver.findScriptForSource(file) !== null;
	}

	/**
	 * Translate runtime coordinates (generated, 1-based) to source coordinates.
	 * Falls back to the primary source URL if the exact line has no mapping.
	 * Returns null if the script has no source map.
	 */
	resolveToSource(scriptId: string, line1Based: number, column: number): SourceLocation | null {
		const original = this.sourceMapResolver.toOriginal(scriptId, line1Based, column);
		if (original) {
			const shown: SourceLocation = {
				file: original.source,
				line: original.line,
				column: original.column + 1,
			};
			if (original.resolvedSource !== original.source) shown.path = original.resolvedSource;
			return shown;
		}
		// Fallback: script has a source map but this line has no mapping
		const primaryUrl = this.sourceMapResolver.getScriptOriginalUrl(scriptId);
		if (primaryUrl) {
			return { file: primaryUrl, line: line1Based };
		}
		return null;
	}

	/**
	 * A pause a guard of ours caused, before a script that breakpoints waited
	 * for: binds them, then goes on. Stays paused when one of them sits right
	 * here, reported as the breakpoint hit it is, or when a step or pause is
	 * under way: the engine ended that in this pause.
	 *
	 * Never stays in V8's pause before a script, though: the engine takes no
	 * step from it. It goes on from that one, and stops again on the same
	 * statement in a pause it does step from: on the breakpoint just bound
	 * there, or because the step or pause under way is asked again.
	 */
	private async settleEntryPause(
		p: Protocol.Debugger.PausedEvent,
		hitBreakpoints: string[],
	): Promise<void> {
		const beforeScript = p.reason === "instrumentation";
		// The entry a handshake still looks for is here, if this script is the program's
		const script = (p.data as { url?: string } | undefined)?.url;
		const entry =
			beforeScript && this.entryAtNextScript && !script?.startsWith(this.dialect.internalUrlPrefix);
		if (entry) this.entryAtNextScript = false;
		let reported = false;
		try {
			const hits = await this.pending.bindAtEntryPause(p, hitBreakpoints);
			const underWay = this.stopRequested === "step" || this.stopRequested === "pause";
			if (beforeScript) {
				if (hits.length === 0 && (underWay || entry)) await this.cdp?.send("Debugger.pause");
			} else if (hits.length > 0) {
				this.reportPause(p, { reason: "breakpoint", hitBreakpoints: hits });
				reported = true;
			} else if (underWay) {
				this.reportPause(p, { reason: this.stopRequested ?? "step" });
				reported = true;
			}
		} finally {
			if (!reported) {
				await this.cdp?.send("Debugger.resume").catch(() => {
					// Disconnected meanwhile
				});
			}
		}
	}

	/** The elements of a probed argument array: the values console.log was given */
	private async logArguments(payload: RemoteObject): Promise<RemoteObject[]> {
		if (payload.subtype !== "array" || !payload.objectId) return [payload];
		const { result } = await this.dialect.getProperties({
			objectId: payload.objectId,
			ownProperties: true,
		});
		return result
			.filter((p) => /^\d+$/.test(p.name))
			.sort((a, b) => Number(a.name) - Number(b.name))
			.flatMap((p) => (p.value ? [p.value] : []));
	}

	/** The exit pause as the user should see it: at the program's own frame, with the exit code */
	private async reportExitPause(p: Protocol.Debugger.PausedEvent, cdp: CdpClient): Promise<void> {
		const code = await ExitStop.exitCode(cdp, p);
		if (this.cdp !== cdp) return; // Gone meanwhile
		this.reportPause(p, {
			reason: code === undefined ? "exit" : `exit code ${code}`,
			frameIndex: ExitStop.programFrame(p, (id) => this.scriptUrl(id)),
		});
	}

	private reportPause(
		p: Protocol.Debugger.PausedEvent,
		pause: { reason: string; hitBreakpoints?: string[]; frameIndex?: number },
	): void {
		if (this.stopRequested !== "entry") this.stopRequested = null;
		this.pauseCount++;
		this.state = "paused";
		const callFrames = p.callFrames;
		this.pausedCallFrames = callFrames ?? [];
		const topFrame = callFrames?.[pause.frameIndex ?? 0];
		const location = topFrame?.location;
		const scriptId = location?.scriptId;
		const url = scriptId ? this.scripts.get(scriptId)?.url : undefined;
		this.pauseInfo = {
			reason: pause.reason,
			hitBreakpoints: pause.hitBreakpoints,
			frameIndex: pause.frameIndex,
			scriptId,
			url,
			line: location?.lineNumber,
			column: location?.columnNumber,
			callFrameCount: callFrames?.length,
		};
		this._notifyStateWaiters();
		const shown = this.displayedPauseInfo();
		if (shown && !this.handshaking) this.events.emit("paused", shown);
	}

	/**
	 * A change to the breakpoint set: made on the next run when a restart is
	 * under way, and told to observers once it is done, or failed partway.
	 */
	private async changingBreakpoints<T>(change: () => Promise<T>): Promise<T> {
		await this.restarting;
		try {
			return await change();
		} finally {
			this.notifyBreakpointsChanged();
		}
	}

	private announceEnded(): void {
		if (this.endAnnounced || (!this.cdp && !this.childProcess)) return;
		this.endAnnounced = true;
		this.events.emit("ended", this.exitCode === undefined ? {} : { exitCode: this.exitCode });
	}

	// ── Private helpers ───────────────────────────────────────────────

	private async connect(
		wsUrl: string,
		runtimeHint: RuntimeName | undefined,
		intent: ConnectIntent,
	): Promise<void> {
		this.log.debug("cdp.connecting", { url: wsUrl });
		const { cdp, dialect } = await openInspector(wsUrl, runtimeHint, this.cdpLog);
		this.cdp = cdp;
		this._dialect = dialect;
		this.endAnnounced = false;
		this.exitCode = undefined;
		this.log.info("cdp.connected", { url: wsUrl, runtime: dialect.name });

		// Handlers before any domain is enabled so no event is missed; "running"
		// before the handshake so waitUntilStopped() has a live target to wait on.
		this.setupCdpEventHandlers(cdp, dialect);
		// An attached target that exits only shows as its socket closing
		void cdp.closed.then(() => {
			if (this.cdp === cdp) this.targetGone("socket.closed");
		});
		if (this.state === "idle") {
			this.state = "running";
			this._notifyStateWaiters();
		}

		// The pauses a handshake reaches are the program's entry, whatever the engine calls them
		this.stopRequested = "entry";
		this.handshaking = true;
		try {
			await dialect.connect(this, intent, async () => {
				if (this.blackboxPatterns.length > 0) {
					await dialect.setBlackboxPatterns(this.blackboxPatterns);
				}
				if (dialect.dropsMessagesAtExit || this.exitStop.wanted) await this.exitStop.install(cdp);
				await resumeBreakpoints(this);
			});
		} finally {
			if (this.stopRequested === "entry") this.stopRequested = null;
			this.handshaking = false;
			this.entryAtNextScript = false;
			if (this.guardsEntry) {
				this.guardsEntry = false;
				// Back to what waiting breakpoints alone ask for
				await this.pending.guard().catch(() => {});
			}
		}
		// Observers hear where the handshake left the program, not the stops it took to get there
		const shown = this.displayedPauseInfo();
		if (shown) this.events.emit("paused", shown);
	}

	/** The target's events, as the dialect reports them in one shape, applied to the session's state. */
	private setupCdpEventHandlers(cdp: CdpClient, dialect: InspectorDialect): void {
		dialect.subscribe({
			paused: (p, hitBreakpoints) => {
				const pause = classifyPause(p, hitBreakpoints, {
					stopRequested: this.stopRequested,
					pending: this.pending,
					functionBreakpoints: this.functionBreakpoints,
					knownBreakpoint: (id) => this.refs.findByRemoteId(id) !== undefined,
					scriptUrl: (id) => this.scriptUrl(id),
				});
				switch (pause.kind) {
					case "exit":
						if (this.exitStop.wanted) void this.reportExitPause(p, cdp);
						else void cdp.send("Debugger.resume").catch(() => {});
						return;
					case "entry":
						this.settleEntryPause(p, pause.hitBreakpoints).catch((err) => {
							// The target may end meanwhile; anything else is a bug worth seeing
							if (!(err instanceof ConnectionClosedError)) {
								this.log.error("entry.pause.failed", { error: String(err) });
							}
						});
						return;
					case "stop":
						this.reportPause(p, pause);
				}
			},

			resumed: () => this.nowRunning(),

			scriptParsed: (script) => {
				// Registered before anything binds to it, so that findScriptUrl() finds it
				this.scripts.set(script.scriptId, script);
				this.pending.trackScript(script.scriptId, script.url, script.sourceMapURL);
			},

			programEnded: () => {
				if (this.cdp === cdp) this.targetGone("program.ended");
			},

			contextDestroyed: () => {
				// The main execution context was destroyed — the script's top-level
				// code has finished. The process may still be alive (servers keep the
				// event loop running, and --inspect keeps it alive too).
				// Mark as "idle" so waiters resolve, but the CDP connection stays
				// open — pause/breakpoints still work if the process is alive.
				this.state = "idle";
				this.pauseInfo = null;
				this._notifyStateWaiters();
				this.announceEnded();
			},

			console: (message) => {
				const args = message.args.map((a) => formatValue(a));
				const printed = message.args.map(printedValue);
				this.pushConsoleMessage({
					timestamp: Date.now(),
					level: message.level,
					text: args.length > 0 ? args.join(" ") : (message.text ?? ""),
					args,
					printed: printed.length > 0 ? printed.join(" ") : (message.text ?? ""),
					url: message.url,
					line: message.line,
				});
			},

			// A logpoint's arguments as an array; each needs a round trip for its elements, kept in order
			logSample: (payload) => {
				const sample = payload;
				this.probedLogs = this.probedLogs.then(async () => {
					const values = await this.logArguments(sample).catch(() => [sample]);
					const args = values.map((v) => formatValue(v));
					this.pushConsoleMessage({
						timestamp: Date.now(),
						level: "log",
						text: args.join(" "),
						args,
						printed: values.map(printedValue).join(" "),
					});
				});
			},

			exception: (details) => {
				const entry: ExceptionEntry = {
					timestamp: Date.now(),
					text: details.text ?? "Exception",
					description: details.exception?.description,
					url: details.url,
					line: details.lineNumber !== undefined ? details.lineNumber + 1 : undefined,
					column: details.columnNumber !== undefined ? details.columnNumber + 1 : undefined,
				};
				const frames = details.stackTrace?.callFrames;
				if (frames) {
					entry.stackTrace = frames
						.map((f) => `  at ${f.functionName || "(anonymous)"} (${f.url}:${f.lineNumber + 1})`)
						.join("\n");
				}
				this.pushException(entry);
			},
		});
	}

	/** The target exited or closed the connection: nothing runs or pauses anymore. */
	private targetGone(why: "child.exit" | "socket.closed" | "program.ended"): void {
		this.log.info("target.gone", { why });
		this.announceEnded();
		this.cdp?.disconnect();
		this.cdp = null;
		this._dialect = null;
		this.pending.reset();
		this.stopRequested = null;
		this.state = "idle";
		this.pauseInfo = null;
		this._notifyStateWaiters();
		for (const cb of this.onProcessExit) cb();
		this.onProcessExit.clear();
	}

	private monitorProcessExit(proc: InspectedProcess): void {
		proc.exited
			.then((exitCode) => {
				this.log.info("child.exit", { code: exitCode ?? null });
				// One the session ended itself (stop, restart) is not the program it debugs now
				if (this.childProcess !== proc) return;
				if (exitCode !== null && exitCode !== undefined) this.exitCode = exitCode;
				this.childProcess = null;
				// The exit can be seen before the socket's last messages are read, such
				// as the program's final output: its closing, after them, ends the session
				if (!this.cdp?.connected) this.targetGone("child.exit");
			})
			.catch((err) => {
				this.log.error("child.exit.error", { error: String(err) });
				// Error waiting for exit, treat as exited
				this.childProcess = null;
				this.state = "idle";
				this.pauseInfo = null;
				this._notifyStateWaiters();
			});
	}

	/** Inspectors bound to "localhost" may listen on one loopback only: Bun picks ::1, Node 127.0.0.1. */
	private async discoverWsUrl(port: number): Promise<string> {
		let response: Response | undefined;
		let lastError: unknown;
		for (const host of ["127.0.0.1", "[::1]"]) {
			try {
				response = await fetch(`http://${host}:${port}/json`);
				break;
			} catch (err) {
				lastError = err;
			}
		}
		if (!response) {
			const reason = lastError instanceof Error ? lastError.message : String(lastError);
			throw new UserError(
				`Cannot connect to inspector at port ${port}: ${reason}`,
				"dbg attach <port> of a process started with --inspect, or dbg launch <command>",
			);
		}

		if (response.status === 404) {
			// Bun's inspector serves no target list; its WebSocket path is whatever the process chose
			throw new UserError(
				`Inspector at port ${port} lists no targets (Bun does not)`,
				`dbg attach ws://localhost:${port}/<path from BUN_INSPECT or --inspect>`,
			);
		}
		if (!response.ok) {
			throw new Error(`Inspector at port ${port} returned HTTP ${response.status}`);
		}

		const targets = InspectorTargets.safeParse(await response.json());
		if (!targets.success) {
			throw new Error(`Inspector at port ${port} answered with something other than a target list`);
		}
		const target = soleTarget(targets.data, port);
		if (!target) {
			throw new Error(`No debug targets found at port ${port}`);
		}
		if (!target.webSocketDebuggerUrl) {
			throw new Error(`Debug target at port ${port} has no webSocketDebuggerUrl`);
		}
		return target.webSocketDebuggerUrl;
	}
}

/**
 * The target an attach by port means. A process lists itself alone; a browser
 * lists its pages among workers and its own UI, and only a single page is
 * what was meant without a doubt.
 */
function soleTarget(targets: InspectorTarget[], port: number): InspectorTarget | undefined {
	const pages = targets.filter((t) => t.type === "page");
	if (pages.length <= 1) return pages[0] ?? targets[0];
	const list = pages.map(
		(page) =>
			`  ${JSON.stringify(page.title ?? "")}  ${page.url ?? ""}  ${page.webSocketDebuggerUrl ?? ""}`,
	);
	throw new UserError(
		`The browser at port ${port} has ${pages.length} pages open:\n${list.join("\n")}`,
		"dbg attach <ws:// URL of the page to debug>",
	);
}

/** A logged value as the program's console prints it: a string as is, the rest as dbg shows it */
function printedValue(value: RemoteObject): string {
	return value.type === "string" ? String(value.value) : formatValue(value);
}

/** What an inspector's /json lists: one entry per debuggable target */
const InspectorTargets = z.array(
	z.object({
		/** "node" for a process; "page", "service_worker" and others in a browser */
		type: z.optional(z.string()),
		title: z.optional(z.string()),
		url: z.optional(z.string()),
		webSocketDebuggerUrl: z.optional(z.string()),
	}),
);
type InspectorTarget = z.infer<typeof InspectorTargets>[number];

function isTargetIdentity(value: unknown): value is TargetIdentity {
	return (
		typeof value === "object" &&
		value !== null &&
		"pid" in value &&
		typeof value.pid === "number" &&
		"command" in value &&
		typeof value.command === "string"
	);
}

/** Evaluated in the target: its pid and command line, the binary first */
const IDENTIFY_TARGET = `typeof process === "object" && process !== null
	? { pid: process.pid, command: [process.execPath, ...process.argv.slice(1)].join(" ") }
	: null`;
