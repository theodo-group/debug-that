import type Protocol from "devtools-protocol/types/protocol.js";
import { MAX_INTERNAL_PAUSE_SKIPS } from "../../constants.ts";
import type { CdpClient } from "../client.ts";
import { asCondition } from "../condition.ts";
import type {
	BreakpointBehavior,
	BreakpointBinding,
	BreakpointSpec,
	BreakpointTarget,
	ConnectIntent,
	ConnectTarget,
	InspectorDialect,
	JsLogger,
	TargetEvents,
} from "../dialect.ts";
import { forwardSharedEvents } from "./events.ts";

export class NodeDialect implements InspectorDialect {
	readonly name = "node" as const;
	readonly internalUrlPrefix = "node:";
	readonly dropsMessagesAtExit = false;

	private beforeScriptsBreakpoint: string | null = null;
	/** The program's own context, among those V8 reports */
	private defaultContextId: number | null = null;

	constructor(private readonly cdp: CdpClient) {}

	/** V8 lists the breakpoints a pause hit; console calls come on the Runtime domain. */
	subscribe(events: TargetEvents): void {
		forwardSharedEvents(this.cdp, events);
		this.cdp.on("Debugger.paused", (p) => events.paused(p, p.hitBreakpoints));
		this.cdp.on("Debugger.scriptParsed", (p) => {
			events.scriptParsed({
				scriptId: p.scriptId,
				url: p.url,
				sourceMapURL: p.sourceMapURL || undefined,
			});
		});
		this.cdp.on("Runtime.consoleAPICalled", (p) => {
			const top = p.stackTrace?.callFrames[0];
			events.console({
				level: p.type ?? "log",
				args: p.args ?? [],
				url: top?.url,
				line: top === undefined ? undefined : top.lineNumber + 1,
			});
		});
		// The program ended and only the connection keeps it alive (see letEndedProgramsExit)
		this.cdp.on("NodeRuntime.waitingForDisconnect", () => events.programEnded());
		// V8 reports every context, those of vm.createContext too (Jest makes one
		// per test file and drops it after); only the main one going is the program's
		this.cdp.on("Runtime.executionContextCreated", (p) => {
			if (p.context.auxData?.isDefault === true) this.defaultContextId = p.context.id;
		});
		this.cdp.on("Runtime.executionContextDestroyed", (p) => {
			if (this.defaultContextId === null || p.executionContextId === this.defaultContextId) {
				events.contextDestroyed();
			}
		});
	}

	async connect(
		target: ConnectTarget,
		intent: ConnectIntent,
		prepare: () => Promise<void>,
	): Promise<void> {
		await this.letEndedProgramsExit();
		if (intent.mode === "launch") {
			// dbg launches with --inspect-brk, holding the program until it connects
			await this.cdp.enableDomains();
			await prepare();
			// At the program's first stop: Node.js has set its flags up by then, and no code of the program ran
			const atFirstStop = intent.holdChildren ? async () => {} : () => this.letChildrenRun();
			if (intent.pauseAtEntry) await this.pauseAtEntry(target, atFirstStop);
			else await this.release(target, atFirstStop);
			return;
		}
		// An attached process says itself whether it is held
		const waited = await this.watchWaitingForDebugger();
		await this.cdp.enableDomains();
		await prepare();
		if (waited()) await this.pauseAtEntry(target);
	}

	/**
	 * V8 breakpoints take only a condition, so hit counts and logs are folded
	 * into it. A script target binds by URL, which survives script reloads.
	 */
	async setBreakpoint(target: BreakpointTarget, spec: BreakpointSpec): Promise<BreakpointBinding> {
		const condition = asCondition(spec, nodeLog);
		if (target.kind === "location") {
			const r = await this.cdp.send("Debugger.setBreakpoint", {
				location: {
					scriptId: target.scriptId,
					lineNumber: spec.line - 1,
					columnNumber: spec.column,
				},
				...(condition ? { condition } : {}),
			});
			return { breakpointId: r.breakpointId, location: r.actualLocation };
		}

		const params: Protocol.Debugger.SetBreakpointByUrlRequest = { lineNumber: spec.line - 1 };
		if (target.kind === "urlRegex") {
			params.urlRegex = target.pattern;
		} else {
			params.url = target.url;
		}
		if (spec.column !== undefined) params.columnNumber = spec.column;
		if (condition) params.condition = condition;

		const r = await this.cdp.send("Debugger.setBreakpointByUrl", params);
		const loc = r.locations[0];
		return {
			breakpointId: r.breakpointId,
			location: loc
				? { scriptId: loc.scriptId, lineNumber: loc.lineNumber, columnNumber: loc.columnNumber }
				: undefined,
		};
	}

	async breakOnFunctionCall(
		functionObjectId: string,
		behavior: BreakpointBehavior,
	): Promise<string | null> {
		const target = await this.functionWithSource(functionObjectId);
		if (!target) return null;
		const condition = asCondition(behavior, nodeLog);
		const r = await this.cdp.send("Debugger.setBreakpointOnFunctionCall", {
			objectId: target,
			...(condition ? { condition } : {}),
		});
		return r.breakpointId;
	}

	async pauseBeforeNewScripts(enabled: boolean): Promise<void> {
		if (enabled === (this.beforeScriptsBreakpoint !== null)) return;
		if (enabled) {
			const r = await this.cdp.send("Debugger.setInstrumentationBreakpoint", {
				instrumentation: "beforeScriptExecution",
			});
			this.beforeScriptsBreakpoint = r.breakpointId;
			return;
		}
		const breakpointId = this.beforeScriptsBreakpoint;
		this.beforeScriptsBreakpoint = null;
		if (breakpointId) await this.cdp.send("Debugger.removeBreakpoint", { breakpointId });
	}

	async breakOnFunctionName(): Promise<null> {
		return null;
	}

	async getBreakableLocations(
		scriptId: string,
		startLine: number,
		endLine: number,
	): Promise<Array<{ line: number; column: number }>> {
		const r = await this.cdp.send("Debugger.getPossibleBreakpoints", {
			start: { scriptId, lineNumber: startLine - 1 },
			end: { scriptId, lineNumber: endLine },
		});
		return r.locations.map((loc) => ({
			line: loc.lineNumber + 1,
			column: (loc.columnNumber ?? 0) + 1,
		}));
	}

	async getProperties(
		params: Protocol.Runtime.GetPropertiesRequest,
	): Promise<Protocol.Runtime.GetPropertiesResponse> {
		return this.cdp.send("Runtime.getProperties", params);
	}

	async setBlackboxPatterns(patterns: string[]): Promise<void> {
		await this.cdp.send("Debugger.setBlackboxPatterns", { patterns });
	}

	async jsLogger(): Promise<JsLogger> {
		return nodeLog;
	}

	// ── Handshake steps ───────────────────────────────────────────────

	/**
	 * A program that ends stays alive while a debugger is connected, "Waiting
	 * for the debugger to disconnect". Asking to hear of it lets dbg let go then
	 * (NodeRuntime.waitingForDisconnect), so it exits as it would without dbg.
	 */
	private async letEndedProgramsExit(): Promise<void> {
		try {
			await this.cdp.sendRaw("NodeRuntime.notifyWhenWaitingForDisconnect", { enabled: true });
		} catch {
			// Runtimes without the NodeRuntime domain do not wait
		}
	}

	/**
	 * child_process.fork() starts its child with the parent's own node flags,
	 * --inspect-brk among them: the child would wait for a debugger nobody
	 * sends, and the program hang. Takes the flag out of what the program
	 * hands on, before any of its code runs.
	 */
	private async letChildrenRun(): Promise<void> {
		await this.cdp.send("Runtime.evaluate", {
			expression:
				"process.execArgv = process.execArgv.filter((flag) => !/^--inspect(-brk|-wait)?(=|$)/.test(flag))",
			returnByValue: true,
		});
	}

	/**
	 * Whether the process is held until an inspector releases it (--inspect-brk,
	 * --inspect-wait), which Node reports as NodeRuntime.waitingForDebugger once
	 * NodeRuntime.enable arrives. Usually that comes before the reply, but not
	 * always; the inspector handles messages in order, so the notification is
	 * in by the time later commands are answered. Read the result after them.
	 */
	private async watchWaitingForDebugger(): Promise<() => boolean> {
		let waiting = false;
		const onWaiting = () => {
			waiting = true;
		};
		this.cdp.on("NodeRuntime.waitingForDebugger", onWaiting);
		try {
			await this.cdp.sendRaw("NodeRuntime.enable");
		} catch {
			// Runtimes without the NodeRuntime domain never hold
		}
		return () => {
			this.cdp.off("NodeRuntime.waitingForDebugger", onWaiting);
			return waiting;
		};
	}

	/**
	 * Older Node.js reports the --inspect-brk pause on Debugger.enable. Newer
	 * versions only hold the process: pause on its first statement, then
	 * release it. That first pause lands in node:internal bootstrap code.
	 * A held program pauses once released, however slow the machine, so the
	 * wait has no bound: it ends with that pause, or with the process gone.
	 */
	private async pauseAtEntry(
		target: ConnectTarget,
		atFirstStop: () => Promise<void> = async () => {},
	): Promise<void> {
		const startStop = await this.watchStartStop();
		try {
			if (!target.isPaused()) {
				const stopped = target.waitUntilStopped(HELD_PROGRAM_STOPS);
				await this.cdp.send("Debugger.pause");
				await this.cdp.send("Runtime.runIfWaitingForDebugger");
				await stopped;
			}
			for (let skips = 0; skips < MAX_INTERNAL_PAUSE_SKIPS; skips++) {
				if (!target.isPaused() || !target.pauseInfo?.url?.startsWith(this.internalUrlPrefix)) break;
				startStop.missedIfReported();
				const stopped = target.waitUntilStopped(HELD_PROGRAM_STOPS);
				await this.cdp.send("Debugger.resume");
				await stopped;
			}
		} finally {
			await startStop.unwatch();
		}
		if (target.isPaused()) await atFirstStop();
	}

	/**
	 * Node.js stops "on start" in the next function it calls once the entry
	 * module is ready: the program's, usually. Now and then it is one of its
	 * loader's, when a command of ours is handled in between, and the program
	 * would run on from there. The stop to take then is the one before the
	 * program's script runs, which V8 only makes for scripts compiled after it
	 * was asked to: so it is asked before the program is released. V8 does not
	 * stay in that stop, but pauses on the script's first statement if asked
	 * during it.
	 */
	private async watchStartStop() {
		const guarded = this.beforeScriptsBreakpoint !== null;
		await this.pauseBeforeNewScripts(true);
		let startReported = false;
		let missed = false;
		const onPaused = (p: Protocol.Debugger.PausedEvent) => {
			// A reason of Node.js's own, not in the protocol's list
			if ((p.reason as string) === "Break on start") startReported = true;
			const script = (p.data as { url?: string } | undefined)?.url;
			if (missed && p.reason === "instrumentation" && !script?.startsWith(this.internalUrlPrefix)) {
				missed = false;
				// Sent as the event arrives: before anyone resumes from this stop
				void this.cdp.send("Debugger.pause").catch(() => {});
			}
		};
		this.cdp.on("Debugger.paused", onPaused);
		return {
			/** To call at a stop in Node.js's own code: if it was the start stop, the program's is still to come */
			missedIfReported: () => {
				missed = startReported;
			},
			unwatch: async () => {
				this.cdp.off("Debugger.paused", onPaused);
				// The session's own guard for waiting breakpoints is left as it asked
				if (!guarded) await this.pauseBeforeNewScripts(false).catch(() => {});
			},
		};
	}

	/**
	 * --inspect-brk stops the program once released ("Break on start"), and
	 * older Node.js already on Debugger.enable: run on from that stop.
	 * (--inspect-wait would not stop, but then ignores Debugger.pause too.)
	 */
	private async release(target: ConnectTarget, atFirstStop: () => Promise<void>): Promise<void> {
		if (!target.isPaused()) {
			const stopped = target.waitUntilStopped(HELD_PROGRAM_STOPS);
			await this.cdp.send("Runtime.runIfWaitingForDebugger");
			await stopped;
		}
		if (!target.isPaused()) return;
		await atFirstStop();
		const resumed = target.waitUntilResumed();
		await this.cdp.send("Debugger.resume");
		await resumed;
	}

	/** Follows bound functions to the one they call; null when that one is a builtin without source. */
	private async functionWithSource(objectId: string): Promise<string | null> {
		// Bound-function chains always end: a function cannot be bound to itself.
		for (let id = objectId; ; ) {
			const { internalProperties = [] } = await this.cdp.send("Runtime.getProperties", {
				objectId: id,
				ownProperties: true,
			});
			if (internalProperties.some((p) => p.name === "[[FunctionLocation]]")) return id;
			const next = internalProperties.find((p) => p.name === "[[TargetFunction]]")?.value?.objectId;
			if (!next) return null;
			id = next;
		}
	}
}

/** A program held for dbg stops once released; nothing but its end can keep that from coming */
const HELD_PROGRAM_STOPS = { timeoutMs: Number.POSITIVE_INFINITY };

/** node:inspector's console reaches inspector clients only, where console.log also prints */
const nodeLog: JsLogger = (expression) =>
	`process.getBuiltinModule("node:inspector").console.log(${expression})`;
