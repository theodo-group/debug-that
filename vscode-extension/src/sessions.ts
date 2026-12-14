import { type FSWatcher, watch } from "node:fs";
import * as vscode from "vscode";
import { DEBUG_TYPE } from "./configuration";
import { type DaemonStatus, getSocketDir, runningSessions, status } from "./daemon";

const REFRESH_MS = 2_000;

/**
 * The agent sessions on this machine as this window sees them: which ones
 * run a program, and which ones the window debugs. Tells its listeners
 * whenever either changes.
 */
export class AgentSessions implements vscode.Disposable {
	private watcher: FSWatcher | null = null;
	/** The agent sessions this window debugs, by debug session id */
	private readonly joinedById = new Map<string, string>();
	/** Counts refreshes, so that a slow one does not overwrite a later one */
	private generation = 0;
	private readonly timer: ReturnType<typeof setInterval>;
	private readonly subscriptions: vscode.Disposable[];
	private readonly changed = new vscode.EventEmitter<DaemonStatus[]>();
	private readonly left = new vscode.EventEmitter<string>();

	/** The sessions that run a program, each time they or what this window debugs change */
	readonly onDidChange = this.changed.event;
	/** A session this window stopped debugging */
	readonly onDidLeave = this.left.event;

	constructor() {
		this.timer = setInterval(() => void this.refresh(), REFRESH_MS);
		this.subscriptions = [
			vscode.debug.onDidStartDebugSession((s) => {
				if (s.type === DEBUG_TYPE) this.joinedById.set(s.id, String(s.configuration.session));
				void this.refresh();
			}),
			vscode.debug.onDidTerminateDebugSession((s) => {
				const session = this.joinedById.get(s.id);
				this.joinedById.delete(s.id);
				if (session !== undefined) this.left.fire(session);
				void this.refresh();
			}),
		];
		void this.refresh();
	}

	/** The agent sessions this window debugs */
	get joined(): string[] {
		return [...new Set(this.joinedById.values())];
	}

	dispose(): void {
		clearInterval(this.timer);
		this.watcher?.close();
		this.changed.dispose();
		this.left.dispose();
		for (const s of this.subscriptions) s.dispose();
	}

	async refresh(): Promise<void> {
		this.watch();
		const generation = ++this.generation;
		const statuses = (await Promise.all(runningSessions().map(status))).filter(
			(s): s is DaemonStatus => s !== null && s.state !== "idle",
		);
		if (generation !== this.generation) return;
		this.changed.fire(statuses);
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
