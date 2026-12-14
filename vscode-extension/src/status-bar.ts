import * as vscode from "vscode";
import type { DaemonStatus } from "./daemon";
import type { AgentSessions } from "./sessions";

/**
 * Shows the agent sessions this window is not debugging yet, and what their
 * programs do: one click joins them.
 */
export class SessionStatusBar implements vscode.Disposable {
	private readonly item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
	private readonly subscriptions: vscode.Disposable[];

	constructor(private readonly sessions: AgentSessions) {
		this.item.command = "debug-that.attach";
		this.subscriptions = [
			sessions.onDidChange((statuses) => this.show(statuses)),
			vscode.workspace.onDidChangeConfiguration((e) => {
				if (e.affectsConfiguration("debug-that.statusBar")) void sessions.refresh();
			}),
		];
	}

	dispose(): void {
		this.item.dispose();
		for (const s of this.subscriptions) s.dispose();
	}

	private show(running: DaemonStatus[]): void {
		const enabled = vscode.workspace.getConfiguration("debug-that").get<boolean>("statusBar", true);
		const joined = new Set(this.sessions.joined);
		const statuses = running.filter((s) => !joined.has(s.session));
		if (!enabled || statuses.length === 0) {
			this.item.hide();
			return;
		}
		const [first] = statuses;
		if (statuses.length === 1 && first) {
			const icon = first.state === "paused" ? "$(debug-pause)" : "$(debug-alt)";
			this.item.text = `${icon} Agent: ${first.session}`;
			this.item.tooltip = describe(first);
		} else {
			this.item.text = `$(debug-alt) Agents: ${statuses.length}`;
			this.item.tooltip = statuses.map(describe).join("\n");
		}
		this.item.show();
	}
}

function describe(s: DaemonStatus): string {
	const where = s.pauseInfo?.url
		? ` at ${s.pauseInfo.url.split("/").pop()}:${s.pauseInfo.line}`
		: "";
	const what = s.state === "paused" ? `paused${where}` : s.state;
	const ide = s.ideConnected ? " (an editor is attached)" : "";
	return `${s.session}: ${s.command ?? "program"} — ${what}${ide}. Click to debug it with the agent.`;
}
