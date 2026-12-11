import { type FSWatcher, watch } from "node:fs";
import * as vscode from "vscode";
import { DEBUG_TYPE } from "./configuration";
import { type DaemonStatus, getSocketDir, runningSessions, status } from "./daemon";

const REFRESH_MS = 2_000;

/**
 * Shows the agent sessions this window is not debugging yet, and what their
 * programs do: one click joins them.
 */
export class SessionStatusBar implements vscode.Disposable {
	private readonly item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
	private watcher: FSWatcher | null = null;
	/** The agent sessions this window debugs */
	private readonly joined = new Map<string, string>();
	/** Counts refreshes, so that a slow one does not overwrite a later one */
	private generation = 0;
	private timer: ReturnType<typeof setInterval>;
	private readonly subscriptions: vscode.Disposable[];

	constructor() {
		this.item.command = "debug-that.attach";
		this.timer = setInterval(() => void this.refresh(), REFRESH_MS);
		this.subscriptions = [
			vscode.debug.onDidStartDebugSession((s) => {
				if (s.type === DEBUG_TYPE) this.joined.set(s.id, String(s.configuration.session));
				void this.refresh();
			}),
			vscode.debug.onDidTerminateDebugSession((s) => {
				this.joined.delete(s.id);
				void this.refresh();
			}),
			vscode.workspace.onDidChangeConfiguration((e) => {
				if (e.affectsConfiguration("debug-that.statusBar")) void this.refresh();
			}),
		];
		void this.refresh();
	}

	dispose(): void {
		clearInterval(this.timer);
		this.watcher?.close();
		this.item.dispose();
		for (const s of this.subscriptions) s.dispose();
	}

	private async refresh(): Promise<void> {
		this.watch();
		const enabled = vscode.workspace.getConfiguration("debug-that").get<boolean>("statusBar", true);
		const joined = new Set(this.joined.values());
		const sessions = runningSessions().filter((name) => !joined.has(name));
		const generation = ++this.generation;
		const statuses = (await Promise.all(sessions.map(status))).filter(
			(s): s is DaemonStatus => s !== null && s.state !== "idle",
		);
		if (generation !== this.generation) return;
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

	/** Refreshes as soon as a session's socket comes or goes */
	private watch(): void {
		if (this.watcher) return;
		try {
			this.watcher = watch(getSocketDir(), () => void this.refresh());
			this.watcher.on("error", () => {
				this.watcher?.close();
				this.watcher = null;
			});
		} catch {
			// No daemon has run yet: the timer looks again
		}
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
