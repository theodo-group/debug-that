import type Protocol from "devtools-protocol/types/protocol.js";
import type { RemoteObject } from "../formatter/values.ts";
import { formatValue } from "../formatter/values.ts";
import { windowAround } from "../formatter/window.ts";
import type { RefTable } from "../refs/ref-table.ts";
import type {
	EvalResult,
	RefScope,
	ScopeEntry,
	SourceOptions,
	StackFrameEntry,
} from "../session/session.ts";
import { NO_SUCH_SCRIPT, STALE_REF, UserError, WHILE_RUNNING } from "../util/user-error.ts";
import type { CdpClient } from "./client.ts";
import type { Evaluated } from "./evaluate.ts";
import type { CdpSession } from "./session.ts";
import { type SourceWindow, sourceWindow } from "./source-view.ts";

export async function evalExpression(
	session: CdpSession,
	expression: string,
	options: {
		frame?: string;
		awaitPromise?: boolean;
		throwOnSideEffect?: boolean;
		timeout?: number;
		/** Evaluate in the global scope even while paused */
		global?: boolean;
		/** Also return the whole value as text, however long */
		full?: boolean;
	} & RefScope = {},
): Promise<EvalResult> {
	const cdp = session.cdp;
	if (!cdp) {
		throw new Error("No active debug session");
	}
	// `await` is only valid in an async function, which keeps the scope it is written in
	const awaits = /\bawait\b/.test(expression);
	const source = awaits ? `(async () => (${expression}))()` : expression;

	const work = (async () => {
		const evaluated = await evaluate(session, cdp, source, options);
		return options.awaitPromise || awaits ? settle(session, cdp, evaluated) : evaluated;
	})();
	const evaluated = await withTimeout(work, options.timeout);
	const result = session.processEvalResult(evaluated, expression, options.refs);
	if (options.full) result.text = await fullText(cdp, evaluated.result);
	return result;
}

async function evaluate(
	session: CdpSession,
	cdp: CdpClient,
	expression: string,
	options: { frame?: string; throwOnSideEffect?: boolean; global?: boolean } & RefScope,
): Promise<Evaluated> {
	const refs = options.refs ?? session.refs;
	const bound = bindRefs(refs, expression);
	if (bound.refs.length > 0) return callWithRefs(cdp, bound);

	// A running target evaluates in its global scope; only frames need a pause.
	if (options.global || session.sessionState !== "paused") {
		if (options.frame) {
			throw new Error("Cannot eval in a frame: process is not paused");
		}
		const params: Protocol.Runtime.EvaluateRequest = {
			expression,
			returnByValue: false,
			generatePreview: true,
		};
		if (options.throwOnSideEffect) params.throwOnSideEffect = true;
		return cdp.send("Runtime.evaluate", params);
	}

	const targetFrame = session.pausedCallFrames[frameIndexOf(refs, options.frame)];
	if (!targetFrame) {
		throw new Error("No call frame available");
	}
	const params: Protocol.Debugger.EvaluateOnCallFrameRequest = {
		callFrameId: targetFrame.callFrameId,
		expression,
		returnByValue: false,
		generatePreview: true,
	};
	if (options.throwOnSideEffect) params.throwOnSideEffect = true;
	return cdp.send("Debugger.evaluateOnCallFrame", params);
}

/**
 * What a promise settles with. Promises settle only while the program runs,
 * since their callbacks are queued work: a paused program can only tell what
 * has settled already.
 */
async function settle(
	session: CdpSession,
	cdp: CdpClient,
	evaluated: Evaluated,
): Promise<Evaluated> {
	const { result } = evaluated;
	const isPromise = result.subtype === "promise" || result.className === "Promise";
	if (evaluated.exceptionDetails || evaluated.wasThrown || !isPromise || !result.objectId) {
		return evaluated;
	}
	if (session.sessionState !== "paused") {
		return cdp.send("Runtime.awaitPromise", {
			promiseObjectId: result.objectId,
			generatePreview: true,
		});
	}
	const { internalProperties = [] } = await session.dialect.getProperties({
		objectId: result.objectId,
		ownProperties: true,
	});
	const slot = (v8: string, jsc: string) =>
		internalProperties.find((p) => p.name === v8 || p.name === jsc)?.value;
	const state = slot("[[PromiseState]]", "status")?.value;
	const value = slot("[[PromiseResult]]", "result") ?? { type: "undefined" as const };
	if (state === "fulfilled") return { result: value };
	if (state === "rejected") return { result: value, wasThrown: true };
	throw new UserError(
		"The promise is pending, and promises only settle while the program runs",
		"dbg continue --wait <seconds>, then eval it again",
	);
}

/** The whole value as text: a string as is, anything else as JSON where it can be. */
async function fullText(cdp: CdpClient, value: Protocol.Runtime.RemoteObject): Promise<string> {
	if (!value.objectId)
		return value.type === "string"
			? String(value.value)
			: (value.description ?? String(value.value));
	const r = await cdp.send("Runtime.callFunctionOn", {
		objectId: value.objectId,
		functionDeclaration: FULL_TEXT,
		returnByValue: true,
	});
	return String(r.result.value);
}

const FULL_TEXT = `function () {
	try { return JSON.stringify(this, null, 2) ?? String(this); } catch { return String(this); }
}`;

function frameIndexOf(refs: RefTable, frameRef?: string): number {
	if (!frameRef) return 0;
	const entry = refs.resolve(frameRef);
	if (entry?.type === "f" && entry.meta?.frameIndex !== undefined) {
		return entry.meta.frameIndex;
	}
	return 0;
}

interface BoundExpression {
	expression: string;
	refs: Array<{ name: string; objectId: string }>;
}

/** Replaces @v/@o/@f refs in the expression with argument names bound to their remote objects. */
function bindRefs(refs: RefTable, expression: string): BoundExpression {
	const bound: BoundExpression = { expression, refs: [] };
	for (const ref of expression.match(/@[vof]\d+/g) ?? []) {
		const objectId = refs.resolveId(ref);
		if (!objectId) continue;
		const name = `__adbg_ref_${ref.slice(1)}`;
		bound.expression = bound.expression.replace(ref, name);
		bound.refs.push({ name, objectId });
	}
	return bound;
}

function callWithRefs(
	cdp: CdpClient,
	bound: BoundExpression,
): Promise<Protocol.Runtime.CallFunctionOnResponse> {
	const argNames = bound.refs.map((r) => r.name).join(", ");
	const params: Protocol.Runtime.CallFunctionOnRequest = {
		functionDeclaration: `function() { return (function(${argNames}) { return ${bound.expression}; })(...arguments) }`,
		arguments: bound.refs.map((r) => ({ objectId: r.objectId })),
		objectId: bound.refs[0]?.objectId,
		returnByValue: false,
		generatePreview: true,
	};
	return cdp.send("Runtime.callFunctionOn", params);
}

async function withTimeout<T>(work: Promise<T>, timeoutMs?: number): Promise<T> {
	if (!timeoutMs) return work;
	const expiry = Bun.sleep(timeoutMs).then(() => {
		throw new Error(`Evaluation timed out after ${timeoutMs}ms`);
	});
	return Promise.race([work, expiry]);
}

export async function getVars(
	session: CdpSession,
	options: { frame?: string; names?: string[]; allScopes?: boolean } & RefScope = {},
): Promise<Array<{ ref: string; name: string; type: string; value: string; scope: string }>> {
	const refs = options.refs ?? session.refs;
	if (!session.cdp) {
		throw new Error("No active debug session");
	}
	if (session.sessionState !== "paused") {
		throw new UserError("Cannot get vars: the process is not paused", WHILE_RUNNING);
	}

	// Determine which frame to inspect — before clearing volatile refs,
	// since @f refs are themselves volatile.
	let frameIndex = 0;
	if (options.frame) {
		const entry = refs.resolve(options.frame);
		if (entry?.type === "f" && entry.meta?.frameIndex !== undefined) {
			frameIndex = entry.meta.frameIndex;
		}
	}

	// Clear volatile refs at the start
	refs.clearVolatile();

	const targetFrame = session.pausedCallFrames[frameIndex];
	if (!targetFrame) {
		return [];
	}

	const scopeChain = targetFrame.scopeChain;
	if (!scopeChain) {
		return [];
	}

	const variables: Array<{
		ref: string;
		name: string;
		type: string;
		value: string;
		scope: string;
	}> = [];

	for (const scope of scopeChain) {
		const scopeType = scope.type;

		// Show all scopes except "global" (too noisy — thousands of entries)
		const includeScope = scopeType !== "global";

		if (includeScope) {
			const scopeObj = scope.object;
			const objectId = scopeObj.objectId;
			if (!objectId) continue;

			const propsResult = await session.dialect.getProperties({
				objectId,
				ownProperties: true,
				generatePreview: true,
			});

			const properties = propsResult.result;

			for (const prop of properties) {
				const propName = prop.name;
				const propValue = prop.value;

				if (!propValue) continue;

				// Skip internal properties
				if (propName.startsWith("__")) continue;

				// Apply name filter if provided
				if (options.names && options.names.length > 0) {
					if (!options.names.includes(propName)) continue;
				}

				const remoteId = propValue.objectId ?? `primitive:${propName}`;
				const ref = refs.addVar(remoteId, propName);

				variables.push({
					ref,
					name: propName,
					type: propValue.type,
					value: formatValue(propValue),
					scope: scopeType,
				});
			}
		}

		// Skip "global" scope
		if (scopeType === "global") continue;
	}

	return variables;
}

/** The scopes of a paused frame, the global one last and marked expensive */
export function getScopes(
	session: CdpSession,
	options: { frame?: string } & RefScope = {},
): ScopeEntry[] {
	if (session.sessionState !== "paused" || !session.cdp) {
		throw new UserError("Cannot get scopes: the process is not paused", WHILE_RUNNING);
	}
	const refs = options.refs ?? session.refs;
	const frame = session.pausedCallFrames[frameIndexOf(refs, options.frame)];
	const scopes: ScopeEntry[] = [];
	for (const scope of frame?.scopeChain ?? []) {
		const objectId = scope.object.objectId;
		if (!objectId) continue;
		const kind = scope.type;
		const label = kind.charAt(0).toUpperCase() + kind.slice(1);
		scopes.push({
			ref: refs.addObject(objectId, kind),
			name: scope.name ? `${label}: ${scope.name}` : label,
			kind,
			expensive: kind === "global",
		});
	}
	return scopes;
}

export interface PropEntry {
	ref?: string;
	name: string;
	type: string;
	value: string;
	isOwn?: boolean;
	isAccessor?: boolean;
	children?: PropEntry[];
}

const MAX_DEPTH = 5;

export async function getProps(
	session: CdpSession,
	ref: string,
	options: {
		own?: boolean;
		internal?: boolean;
		depth?: number;
	} & RefScope = {},
): Promise<PropEntry[]> {
	if (!session.cdp) {
		throw new Error("No active debug session");
	}

	const refs = options.refs ?? session.refs;
	const entry = refs.resolve(ref);
	if (!entry) {
		throw new UserError(`Unknown ref: ${ref}`, STALE_REF);
	}

	if (entry.pending) {
		throw new Error(`Ref ${ref} is a pending breakpoint and has no properties`);
	}

	// Verify it's a valid object ID (not a primitive placeholder)
	if (entry.remoteId.startsWith("primitive:") || entry.remoteId.startsWith("eval:")) {
		throw new Error(`Ref ${ref} is a primitive and has no properties`);
	}

	const depth = Math.min(options.depth ?? 1, MAX_DEPTH);
	return fetchPropsRecursive(session, refs, entry.remoteId, options, depth);
}

async function fetchPropsRecursive(
	session: CdpSession,
	refs: RefTable,
	objectId: string,
	options: { own?: boolean; internal?: boolean },
	remainingDepth: number,
): Promise<PropEntry[]> {
	const propsParams: Protocol.Runtime.GetPropertiesRequest = {
		objectId,
		ownProperties: options.own ?? true,
		generatePreview: true,
	};

	if (options.internal) {
		propsParams.accessorPropertiesOnly = false;
	}

	const propsResult = await session.dialect.getProperties(propsParams);
	const properties = propsResult.result ?? [];
	const internalProps = options.internal ? (propsResult.internalProperties ?? []) : [];

	const result: PropEntry[] = [];

	for (const prop of properties) {
		const propName = prop.name;
		const propValue = prop.value;
		const isOwn = prop.isOwn;
		const getDesc = prop.get;
		const setDesc = prop.set;
		const isAccessor =
			!!(getDesc?.type && getDesc.type !== "undefined") ||
			!!(setDesc?.type && setDesc.type !== "undefined");

		if (!propValue && !isAccessor) continue;

		const displayValue: RemoteObject = propValue ?? {
			type: "function",
			description: "getter/setter",
		};

		let propRef: string | undefined;
		if (propValue?.objectId) {
			propRef = refs.addObject(propValue.objectId, propName);
		}

		const item: PropEntry = {
			name: propName,
			type: displayValue.type,
			value: formatValue(displayValue),
		};

		if (propRef) {
			item.ref = propRef;
		}
		if (isOwn !== undefined) {
			item.isOwn = isOwn;
		}
		if (isAccessor) {
			item.isAccessor = true;
		}

		// Recursive expansion for depth > 1
		if (propValue?.objectId && remainingDepth > 1) {
			item.children = await fetchPropsRecursive(
				session,
				refs,
				propValue.objectId,
				options,
				remainingDepth - 1,
			);
		}

		result.push(item);
	}

	// Add internal properties
	for (const prop of internalProps) {
		const propName = prop.name;
		const propValue = prop.value;

		if (!propValue) continue;

		let propRef: string | undefined;
		if (propValue.objectId) {
			propRef = refs.addObject(propValue.objectId, propName);
		}

		const item: PropEntry = {
			name: `[[${propName}]]`,
			type: propValue.type,
			value: formatValue(propValue),
		};

		if (propRef) {
			item.ref = propRef;
		}

		// Recursive expansion for internal properties too
		if (propValue.objectId && remainingDepth > 1) {
			item.children = await fetchPropsRecursive(
				session,
				refs,
				propValue.objectId,
				options,
				remainingDepth - 1,
			);
		}

		result.push(item);
	}

	return result;
}

export async function getSource(
	session: CdpSession,
	options: SourceOptions = {},
): Promise<SourceWindow> {
	if (!session.cdp) {
		throw new Error("No active debug session");
	}
	const paused = session.sessionState === "paused" ? session.pauseInfo : null;

	let scriptId: string | undefined;
	let source: string | undefined;
	// A position given in a script is in the script's own text, so show that text
	let generated = options.generated;
	if (options.file) {
		const mapped = options.generated
			? null
			: session.sourceMapResolver.findScriptForSource(options.file);
		if (mapped) {
			scriptId = mapped.scriptId;
			source = options.file;
		} else {
			if (options.at) generated = true;
			const url = session.findScriptUrl(options.file);
			if (!url) throw new UserError(`No loaded script matches "${options.file}"`, NO_SUCH_SCRIPT);
			scriptId = session.findScriptIdByUrl(url);
		}
	} else {
		if (!paused?.scriptId) {
			throw new UserError(
				"Not paused, so no current source",
				"dbg source <file>:<line>[:<column>]",
			);
		}
		if (options.at)
			throw new UserError("A position needs its file", "dbg source <file>:<line>[:<column>]");
		scriptId = paused.scriptId;
	}
	if (!scriptId) {
		throw new Error("Could not determine script to show");
	}

	const position =
		paused?.scriptId === scriptId && paused.line !== undefined
			? { line: paused.line, column: paused.column }
			: null;
	return sourceWindow(session, scriptId, position, {
		context: options.lines ?? 5,
		all: options.all,
		generated,
		source,
		at: options.at,
	});
}

export function getScripts(
	session: CdpSession,
	filter?: string,
): Array<{ scriptId: string; url: string; sourceMapURL?: string }> {
	const result: Array<{ scriptId: string; url: string; sourceMapURL?: string }> = [];
	for (const info of session.scripts.values()) {
		// Filter out empty-URL scripts
		if (!info.url) continue;
		// Apply filter if provided
		if (filter && !info.url.includes(filter)) continue;

		const entry: { scriptId: string; url: string; sourceMapURL?: string } = {
			scriptId: info.scriptId,
			url: info.url,
		};
		if (info.sourceMapURL) {
			entry.sourceMapURL = info.sourceMapURL;
		}
		result.push(entry);
	}
	return result;
}

export function getStack(
	session: CdpSession,
	options: { asyncDepth?: number; generated?: boolean; filter?: string } & RefScope = {},
): Array<{
	ref: string;
	functionName: string;
	file: string;
	line: number;
	column?: number;
	isAsync?: boolean;
}> {
	if (session.sessionState !== "paused" || !session.cdp) {
		throw new UserError("Not paused", WHILE_RUNNING);
	}

	// Clear volatile refs so frame refs are fresh
	const refs = options.refs ?? session.refs;
	refs.clearVolatile();

	const callFrames = session.pausedCallFrames;
	const stackFrames: Array<{
		ref: string;
		functionName: string;
		file: string;
		line: number;
		column?: number;
		isAsync?: boolean;
	}> = [];

	for (let i = 0; i < callFrames.length; i++) {
		const frame = callFrames[i];
		if (!frame) continue;
		const callFrameId = frame.callFrameId;
		const funcName = frame.functionName || "(anonymous)";
		const loc = frame.location;
		const sid = loc.scriptId;
		const lineNum = loc.lineNumber + 1; // 1-based
		const colNum = loc.columnNumber;
		let url = session.scripts.get(sid)?.url ?? "";
		let displayLine = lineNum;
		let displayCol = colNum !== undefined ? colNum + 1 : undefined;
		let resolvedName: string | null = null;
		let path: string | undefined;

		if (!options.generated) {
			const resolved = session.resolveToSource(sid, lineNum, colNum ?? 0);
			if (resolved) {
				url = resolved.file;
				path = resolved.path;
				displayLine = resolved.line;
				displayCol = resolved.column;
			}
			const smOriginal = session.sourceMapResolver.toOriginal(sid, lineNum, colNum ?? 0);
			resolvedName = smOriginal?.name ?? null;
		}

		const ref = refs.addFrame(callFrameId, funcName, { frameIndex: i });

		const stackEntry: StackFrameEntry = {
			ref,
			functionName: resolvedName ?? funcName,
			file: url,
			line: displayLine,
		};
		if (displayCol !== undefined) {
			stackEntry.column = displayCol;
		}
		if (path) stackEntry.path = path;

		stackFrames.push(stackEntry);
	}

	if (options.filter) {
		const filterLower = options.filter.toLowerCase();
		return stackFrames.filter(
			(f) =>
				f.functionName.toLowerCase().includes(filterLower) ||
				f.file.toLowerCase().includes(filterLower),
		);
	}

	return stackFrames;
}

export async function searchInScripts(
	session: CdpSession,
	query: string,
	options: {
		scriptId?: string;
		isRegex?: boolean;
		caseSensitive?: boolean;
		/** Characters of context returned around each match */
		width?: number;
	} = {},
): Promise<Array<{ url: string; line: number; column: number; content: string }>> {
	if (!session.cdp) {
		throw new Error("No active debug session");
	}

	const scripts = options.scriptId
		? [session.scripts.get(options.scriptId)].filter((s) => s !== undefined)
		: [...session.scripts.values()].filter((s) => s.url);

	const results: Array<{ url: string; line: number; column: number; content: string }> = [];
	for (const script of scripts) {
		let matches: Array<{ lineNumber: number; lineContent: string }>;
		try {
			const r = await session.cdp.send("Debugger.searchInContent", {
				scriptId: script.scriptId,
				query,
				isRegex: options.isRegex ?? false,
				caseSensitive: options.caseSensitive ?? false,
			});
			matches = r.result ?? [];
		} catch {
			continue; // Script may have been garbage collected
		}
		for (const match of matches) {
			// The protocol reports the line only; locate the match ourselves for the column.
			const column = matchColumn(match.lineContent, query, options);
			results.push({
				url: script.url,
				line: match.lineNumber + 1,
				column: column + 1,
				content: windowAround(match.lineContent, column, options.width).text,
			});
		}
	}
	return results;
}

function matchColumn(
	content: string,
	query: string,
	options: { isRegex?: boolean; caseSensitive?: boolean },
): number {
	let index = -1;
	if (options.isRegex) {
		try {
			index = new RegExp(query, options.caseSensitive ? "" : "i").exec(content)?.index ?? -1;
		} catch {
			index = -1;
		}
	} else if (options.caseSensitive) {
		index = content.indexOf(query);
	} else {
		index = content.toLowerCase().indexOf(query.toLowerCase());
	}
	return Math.max(0, index);
}
