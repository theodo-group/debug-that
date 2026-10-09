import * as vscode from "vscode";

/** Sent by the bridge (src/bridge/breakpoints.ts in debug-that) */
export const AGENT_BREAKPOINT_EVENT = "debugThat/agentBreakpoint";

interface AgentBreakpoint {
	id: number;
	path?: string;
	functionName?: string;
	line?: number;
	column?: number;
	condition?: string;
	hitCondition?: string;
	logMessage?: string;
	enabled: boolean;
}

interface AgentBreakpointEvent {
	reason: "new" | "changed" | "removed";
	breakpoint: AgentBreakpoint;
}

/**
 * The agent's breakpoints in the editor. DAP's own `breakpoint` event cannot
 * carry a condition or a log message, so the bridge sends these in full and
 * they are added as the user's own would be: VS Code then sends them back
 * in its next request, which tells the bridge the editor holds them.
 *
 * They belong to the agent's session: they leave the editor when the debug
 * session ends, and come back with the next attach.
 */
export class AgentBreakpoints implements vscode.Disposable {
	/** Per debug session: the bridge's id of each breakpoint added for it */
	private added = new Map<string, Map<number, vscode.Breakpoint>>();
	private readonly subscriptions: vscode.Disposable[];

	constructor() {
		this.subscriptions = [
			vscode.debug.onDidReceiveDebugSessionCustomEvent((e) => this.received(e)),
			vscode.debug.onDidTerminateDebugSession((session) => this.ended(session)),
		];
	}

	dispose(): void {
		for (const s of this.subscriptions) s.dispose();
		for (const byId of this.added.values()) vscode.debug.removeBreakpoints([...byId.values()]);
		this.added.clear();
	}

	private received(e: vscode.DebugSessionCustomEvent): void {
		if (e.event !== AGENT_BREAKPOINT_EVENT) return;
		const { reason, breakpoint } = e.body as AgentBreakpointEvent;
		let byId = this.added.get(e.session.id);
		if (!byId) {
			byId = new Map();
			this.added.set(e.session.id, byId);
		}
		const existing = byId.get(breakpoint.id);
		if (reason === "removed") {
			if (existing) vscode.debug.removeBreakpoints([existing]);
			byId.delete(breakpoint.id);
			return;
		}
		if (reason === "changed") {
			// Only being toggled changes what the editor shows; the rest the bridge reports itself
			if (!existing || existing.enabled === breakpoint.enabled) return;
			vscode.debug.removeBreakpoints([existing]);
			byId.delete(breakpoint.id);
		}
		const created = toVsCode(breakpoint);
		if (!created || alreadyThere(created)) return;
		vscode.debug.addBreakpoints([created]);
		byId.set(breakpoint.id, created);
	}

	private ended(session: vscode.DebugSession): void {
		const byId = this.added.get(session.id);
		if (!byId) return;
		this.added.delete(session.id);
		vscode.debug.removeBreakpoints([...byId.values()]);
	}
}

function toVsCode(bp: AgentBreakpoint): vscode.Breakpoint | null {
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
