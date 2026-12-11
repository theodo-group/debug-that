import * as vscode from "vscode";
import {
	AGENT_BREAKPOINT_EVENT,
	type AgentBreakpointEventBody,
	EDITOR_BREAKPOINT_REQUEST,
	type EditorBreakpointArguments,
	type ShownBreakpoint,
} from "../../src/bridge/protocol";
import { DEBUG_TYPE } from "./configuration";

/**
 * One set of breakpoints between the editor and the agent's session, the
 * part DAP cannot say.
 *
 * Toward the editor: DAP's own `breakpoint` event cannot carry a condition
 * or a log message, so the bridge sends the agent's breakpoints in full and
 * they are added as the user's own would be. They belong to the agent's
 * session: they leave the editor when the debug session ends, and come back
 * with the next attach.
 *
 * Toward the session: DAP sends a file's whole list, from which a removal
 * can only be guessed. So the bridge takes the lists as additions only, and
 * what the user removes, disables or enables is said here, one breakpoint
 * at a time, the agent's as well as their own.
 */
export class AgentBreakpoints implements vscode.Disposable {
	/** Per debug session: the bridge's id of each breakpoint added for it */
	private added = new Map<string, Map<number, vscode.Breakpoint>>();
	/** The debug-that sessions under way, which hear what the user does */
	private sessions = new Map<string, vscode.DebugSession>();
	/** Breakpoints this class is removing itself: not the user's doing, so not reported */
	private removing = new Set<string>();
	private readonly subscriptions: vscode.Disposable[];

	constructor() {
		this.subscriptions = [
			vscode.debug.onDidReceiveDebugSessionCustomEvent((e) => this.received(e)),
			vscode.debug.onDidStartDebugSession((session) => {
				if (session.type === DEBUG_TYPE) this.sessions.set(session.id, session);
			}),
			vscode.debug.onDidTerminateDebugSession((session) => this.ended(session)),
			vscode.debug.onDidChangeBreakpoints((e) => {
				for (const bp of e.removed) this.report("removed", bp);
				for (const bp of e.changed) this.report(bp.enabled ? "enabled" : "disabled", bp);
			}),
		];
	}

	dispose(): void {
		for (const s of this.subscriptions) s.dispose();
		for (const byId of this.added.values()) this.remove([...byId.values()]);
		this.added.clear();
		this.sessions.clear();
	}

	private received(e: vscode.DebugSessionCustomEvent): void {
		if (e.event !== AGENT_BREAKPOINT_EVENT) return;
		const { reason, breakpoint } = e.body as AgentBreakpointEventBody;
		let byId = this.added.get(e.session.id);
		if (!byId) {
			byId = new Map();
			this.added.set(e.session.id, byId);
		}
		const existing = byId.get(breakpoint.id);
		if (reason === "removed") {
			if (existing) this.remove([existing]);
			byId.delete(breakpoint.id);
			return;
		}
		if (reason === "changed") {
			// Only being toggled changes what the editor shows; the rest the bridge reports itself
			if (!existing || existing.enabled === breakpoint.enabled) return;
			this.remove([existing]);
			byId.delete(breakpoint.id);
		}
		const created = toVsCode(breakpoint);
		if (!created || alreadyThere(created)) return;
		vscode.debug.addBreakpoints([created]);
		byId.set(breakpoint.id, created);
	}

	private ended(session: vscode.DebugSession): void {
		this.sessions.delete(session.id);
		const byId = this.added.get(session.id);
		if (!byId) return;
		this.added.delete(session.id);
		this.remove([...byId.values()]);
	}

	/** Takes breakpoints out of the editor without that counting as the user removing them */
	private remove(breakpoints: vscode.Breakpoint[]): void {
		for (const bp of breakpoints) this.removing.add(bp.id);
		vscode.debug.removeBreakpoints(breakpoints);
	}

	/** Tells the sessions what the user did to a breakpoint */
	private report(change: EditorBreakpointArguments["change"], bp: vscode.Breakpoint): void {
		if (change === "removed" && this.removing.delete(bp.id)) return;
		const where = placeOf(bp);
		if (!where) return;
		const args: EditorBreakpointArguments = { change, ...where };
		for (const session of this.sessions.values()) {
			// A session that ended meanwhile has nothing left to change
			session.customRequest(EDITOR_BREAKPOINT_REQUEST, args).then(undefined, () => {});
		}
	}
}

/** Where a breakpoint is, as the bridge finds it: lines and columns counted from 1 */
function placeOf(bp: vscode.Breakpoint): Omit<EditorBreakpointArguments, "change"> | null {
	if (bp instanceof vscode.FunctionBreakpoint) return { functionName: bp.functionName };
	if (!(bp instanceof vscode.SourceBreakpoint) || bp.location.uri.scheme !== "file") return null;
	const { line, character } = bp.location.range.start;
	return {
		path: bp.location.uri.fsPath,
		line: line + 1,
		...(character > 0 ? { column: character + 1 } : {}),
	};
}

function toVsCode(bp: ShownBreakpoint): vscode.Breakpoint | null {
	if (bp.functionName) {
		return new vscode.FunctionBreakpoint(
			bp.functionName,
			bp.enabled,
			bp.condition,
			bp.hitCondition,
			bp.logMessage,
		);
	}
	if (!bp.path || bp.line === undefined) return null;
	const position = new vscode.Position(bp.line - 1, Math.max(0, (bp.column ?? 1) - 1));
	return new vscode.SourceBreakpoint(
		new vscode.Location(vscode.Uri.file(bp.path), position),
		bp.enabled,
		bp.condition,
		bp.hitCondition,
		bp.logMessage,
	);
}

/** The user has that breakpoint already: one more would only double the gutter's mark */
function alreadyThere(bp: vscode.Breakpoint): boolean {
	return vscode.debug.breakpoints.some((other) => {
		if (
			other.condition !== bp.condition ||
			other.hitCondition !== bp.hitCondition ||
			other.logMessage !== bp.logMessage
		) {
			return false;
		}
		if (bp instanceof vscode.FunctionBreakpoint) {
			return other instanceof vscode.FunctionBreakpoint && other.functionName === bp.functionName;
		}
		return (
			bp instanceof vscode.SourceBreakpoint &&
			other instanceof vscode.SourceBreakpoint &&
			other.location.uri.fsPath === bp.location.uri.fsPath &&
			other.location.range.start.line === bp.location.range.start.line
		);
	});
}
