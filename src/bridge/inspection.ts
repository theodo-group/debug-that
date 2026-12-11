import { basename } from "node:path";
import type { DebugProtocol } from "@vscode/debugprotocol";
import { RefTable } from "../refs/ref-table.ts";
import type { PropEntry, Session, StackFrameEntry } from "../session/session.ts";
import { type EditorPaths, localPath } from "./translate.ts";

type Handle =
	| { kind: "scope"; ref: string; frameRef: string }
	| { kind: "object"; ref: string; evaluateName?: string; frameRef?: string };

/**
 * What the IDE reads of one pause: frames, scopes, variables, evaluations.
 * It names them in a ref table of its own, so the agent's @refs stay as the
 * agent was shown them however much the IDE reads; and DAP's integer ids map
 * to those refs until the pause ends.
 */
export class PauseView {
	private refs = new RefTable();
	private frames: StackFrameEntry[] | null = null;
	private handles = new Map<number, Handle>();
	/** Ids are never reused: a late request about an earlier pause finds nothing, not something else */
	private nextHandle = 1;
	/** Frame ids of this pause are firstFrameId + their position */
	private firstFrameId = 1;
	/** Sources without a file on disk, which the IDE asks for by number */
	private sourceUrls = new Map<number, string>();
	private sourceRefs = new Map<string, number>();

	constructor(
		private readonly session: () => Session | null,
		private readonly paths: () => EditorPaths,
	) {}

	/** The pause ended, or another began: every id handed out is void */
	reset(): void {
		this.refs = new RefTable();
		this.firstFrameId += Math.max(this.frames?.length ?? 0, 1);
		this.frames = null;
		this.handles.clear();
	}

	stackTrace(args: DebugProtocol.StackTraceArguments): DebugProtocol.StackTraceResponse["body"] {
		const frames = this.currentFrames();
		const start = args.startFrame ?? 0;
		const end = args.levels ? start + args.levels : frames.length;
		return {
			stackFrames: frames.slice(start, end).map((frame, i) => {
				const source = this.sourceOf(frame.path ?? frame.file);
				const shown: DebugProtocol.StackFrame = {
					id: this.firstFrameId + start + i,
					name: frame.isAsync ? `${frame.functionName} (async)` : frame.functionName,
					line: frame.line,
					column: frame.column ?? 1,
				};
				if (source) shown.source = source;
				if (!source?.path) shown.presentationHint = "subtle";
				return shown;
			}),
			totalFrames: frames.length,
		};
	}

	async scopes(args: DebugProtocol.ScopesArguments): Promise<DebugProtocol.ScopesResponse["body"]> {
		const session = this.requireSession();
		const frameRef = this.frameRef(args.frameId);
		const scopes = await session.getScopes({ frame: frameRef, refs: this.refs });
		return {
			scopes: scopes.map((scope) => {
				const shown: DebugProtocol.Scope = {
					name: scope.name,
					variablesReference: this.handle({ kind: "scope", ref: scope.ref, frameRef }),
					expensive: scope.expensive,
				};
				const hint = scopeHint(scope.kind);
				if (hint) shown.presentationHint = hint;
				return shown;
			}),
		};
	}

	async variables(
		args: DebugProtocol.VariablesArguments,
	): Promise<DebugProtocol.VariablesResponse["body"]> {
		const session = this.requireSession();
		const handle = this.handles.get(args.variablesReference);
		if (!handle) return { variables: [] };
		const props = await session.getProps(handle.ref, {
			refs: this.refs,
			own: true,
			// An object's internal slots are where a Map or a Set keeps its entries
			internal: handle.kind === "object",
		});
		const start = args.start ?? 0;
		const end = args.count ? start + args.count : props.length;
		return { variables: props.slice(start, end).map((prop) => this.variable(prop, handle)) };
	}

	async setVariable(
		args: DebugProtocol.SetVariableArguments,
	): Promise<DebugProtocol.SetVariableResponse["body"]> {
		const session = this.requireSession();
		const handle = this.handles.get(args.variablesReference);
		if (!handle) throw new Error("That variable is gone: the program moved on since");
		if (handle.kind === "scope") {
			const set = await session.setVariable(args.name, args.value, {
				frame: handle.frameRef,
				refs: this.refs,
			});
			return { value: set.newValue, type: set.type };
		}
		const target = handle.evaluateName ? memberName(handle.evaluateName, args.name) : undefined;
		if (!target) throw new Error(`Cannot assign to ${args.name} here`);
		const result = await session.eval(`${target} = ${args.value}`, {
			frame: handle.frameRef,
			refs: this.refs,
		});
		return { value: result.value, type: result.type };
	}

	async evaluate(
		args: DebugProtocol.EvaluateArguments,
	): Promise<DebugProtocol.EvaluateResponse["body"]> {
		const session = this.requireSession();
		if (args.context === "hover" && !READ_ONLY.test(args.expression.trim())) {
			throw new Error("Only names and members are evaluated on hover");
		}
		const frameRef = args.frameId === undefined ? undefined : this.frameRef(args.frameId);
		const result = await session.eval(args.expression, {
			frame: frameRef,
			refs: this.refs,
			// Hovering must not change the program
			throwOnSideEffect: args.context === "hover",
			context: args.context === "watch" || args.context === "hover" ? args.context : "repl",
		});
		return {
			result: result.value,
			type: result.type,
			variablesReference: result.objectId
				? this.handle({
						kind: "object",
						ref: result.ref,
						evaluateName: args.expression,
						frameRef,
					})
				: 0,
		};
	}

	async source(args: DebugProtocol.SourceArguments): Promise<DebugProtocol.SourceResponse["body"]> {
		const session = this.requireSession();
		const id = args.source?.sourceReference ?? args.sourceReference;
		const url = this.sourceUrls.get(id);
		if (!url) throw new Error(`No source is known by the number ${id}`);
		const source = await session.getSource({ file: url, all: true });
		return { content: source.lines.map((line) => line.text).join("\n") };
	}

	/** A file the IDE can open: on disk by path, else read through the session by number */
	sourceOf(urlOrPath: string): DebugProtocol.Source | undefined {
		if (!urlOrPath) return undefined;
		const local = localPath(urlOrPath);
		if (local) {
			const path = this.paths().toEditor(local);
			return { name: basename(path), path };
		}
		let id = this.sourceRefs.get(urlOrPath);
		if (id === undefined) {
			id = this.sourceRefs.size + 1;
			this.sourceRefs.set(urlOrPath, id);
			this.sourceUrls.set(id, urlOrPath);
		}
		return { name: urlOrPath, sourceReference: id, presentationHint: "deemphasize" };
	}

	private currentFrames(): StackFrameEntry[] {
		if (this.frames) return this.frames;
		const session = this.session();
		if (!session || session.getStatus().state !== "paused") return [];
		this.frames = session.getStack({ refs: this.refs });
		return this.frames;
	}

	/** A DAP frame id is its position in the stack, from this pause's first id */
	private frameRef(frameId: number): string {
		const frame = this.currentFrames()[frameId - this.firstFrameId];
		if (!frame) throw new Error("That frame is gone: the program moved on since");
		return frame.ref;
	}

	private variable(prop: PropEntry, parent: Handle): DebugProtocol.Variable {
		const evaluateName =
			parent.kind === "scope"
				? prop.name
				: parent.evaluateName && memberName(parent.evaluateName, prop.name);
		const variable: DebugProtocol.Variable = {
			name: prop.name,
			value: prop.value,
			type: prop.type,
			variablesReference: prop.ref
				? this.handle({ kind: "object", ref: prop.ref, evaluateName, frameRef: parent.frameRef })
				: 0,
		};
		if (evaluateName) variable.evaluateName = evaluateName;
		return variable;
	}

	private handle(handle: Handle): number {
		const id = this.nextHandle++;
		this.handles.set(id, handle);
		return id;
	}

	private requireSession(): Session {
		const session = this.session();
		if (!session) throw new Error("No program is being debugged");
		return session;
	}
}

/**
 * What a hover may evaluate: a name and its members (`order.items[0].price`,
 * `node->next`).
 * Not every engine can refuse side effects (JSC cannot), and a hover must
 * not change the program.
 */
const READ_ONLY =
	/^[A-Za-z_$][\w$]*(?:\s*(?:\?\.|\.|->)\s*[A-Za-z_$][\w$]*|\s*\[\s*(?:\d+|"[^"]*"|'[^']*')\s*\])*$/;

function scopeHint(kind: string): string | undefined {
	const k = kind.toLowerCase();
	if (k === "local" || k === "locals") return "locals";
	if (k === "arguments") return "arguments";
	if (k === "registers") return "registers";
	return undefined;
}

/** An expression for a member of what `parent` names, when there is one */
function memberName(parent: string, name: string): string | undefined {
	if (name.startsWith("[[")) return undefined; // Internal slots cannot be named
	if (/^\d+$/.test(name)) return `${parent}[${name}]`;
	if (/^[A-Za-z_$][\w$]*$/.test(name)) return `${parent}.${name}`;
	return `${parent}[${JSON.stringify(name)}]`;
}
