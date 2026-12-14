import type Protocol from "devtools-protocol/types/protocol.js";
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
	PageIdentity,
	RuntimeName,
	TargetEvents,
} from "../dialect.ts";
import { forwardSharedEvents } from "./events.ts";

/**
 * The Chrome DevTools Protocol as V8 speaks it, whatever hosts the engine.
 * The host decides the rest: how a program starts and ends, which scripts
 * are its own, and where a log goes (Node.js, a Chrome page).
 */
export abstract class V8Dialect implements InspectorDialect {
	abstract readonly name: RuntimeName;
	abstract readonly internalUrlPrefix: string;
	readonly dropsMessagesAtExit = false;
	/** How the host logs to dbg alone: see jsLogger() */
	protected abstract readonly log: JsLogger;

	private beforeScriptsBreakpoint: string | null = null;

	constructor(protected readonly cdp: CdpClient) {}

	abstract connect(
		target: ConnectTarget,
		intent: ConnectIntent,
		prepare: () => Promise<void>,
	): Promise<void>;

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
	}

	async page(): Promise<PageIdentity | null> {
		return null;
	}

	/**
	 * V8 breakpoints take only a condition, so hit counts and logs are folded
	 * into it. A script target binds by URL, which survives script reloads.
	 */
	async setBreakpoint(target: BreakpointTarget, spec: BreakpointSpec): Promise<BreakpointBinding> {
		const condition = asCondition(spec, this.log);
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
		const condition = asCondition(behavior, this.log);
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
		return this.log;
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
