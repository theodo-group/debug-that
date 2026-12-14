import { realpathSync } from "node:fs";
import * as vscode from "vscode";
import { folderFit } from "../../src/bridge/protocol";
import { attachTo } from "./configuration";
import type { DaemonStatus } from "./daemon";
import type { AgentSessions } from "./sessions";

const SETTING = "followAgent";

/**
 * Follow agent: this window joins by itself the agent sessions started in
 * its folders, so that its user sees what the agent debugs without a click.
 * A switch in the status bar turns it off and on.
 */
export class FollowAgent implements vscode.Disposable {
	private readonly item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 49);
	/** Sessions the user walked out of: theirs to rejoin, not ours */
	private readonly declined = new Set<string>();
	/** Sessions being joined right now */
	private readonly joining = new Set<string>();
	private readonly subscriptions: vscode.Disposable[];

	constructor(private readonly sessions: AgentSessions) {
		this.item.command = "debug-that.toggleFollow";
		this.subscriptions = [
			sessions.onDidChange((statuses) => void this.follow(statuses)),
			sessions.onDidLeave((session) => this.declined.add(session)),
			vscode.workspace.onDidChangeConfiguration((e) => {
				if (e.affectsConfiguration(`debug-that.${SETTING}`)) void sessions.refresh();
			}),
		];
	}

	get enabled(): boolean {
		return vscode.workspace.getConfiguration("debug-that").get<boolean>(SETTING, true);
	}

	/** Switches following for this user, in every window */
	async toggle(): Promise<void> {
		await vscode.workspace
			.getConfiguration("debug-that")
			.update(SETTING, !this.enabled, vscode.ConfigurationTarget.Global);
	}

	/** Joins a session because it was asked for: what the user declined before no longer holds */
	async join(session: string): Promise<boolean> {
		this.declined.delete(session);
		if (this.sessions.joined.includes(session)) return true;
		this.joining.add(session);
		try {
			return await vscode.debug.startDebugging(
				vscode.workspace.workspaceFolders?.[0],
				attachTo(session),
			);
		} finally {
			this.joining.delete(session);
		}
	}

	dispose(): void {
		this.item.dispose();
		for (const s of this.subscriptions) s.dispose();
	}

	private async follow(statuses: DaemonStatus[]): Promise<void> {
		const running = new Set(statuses.map((s) => s.session));
		// A session that ended takes the user's refusal with it: the next one by that name is new
		for (const session of this.declined) if (!running.has(session)) this.declined.delete(session);

		const here = statuses.filter((s) => s.cwd !== undefined && folderFit(openFolders(), s.cwd) > 0);
		this.show(here.length > 0);
		if (!this.enabled) return;

		const joined = new Set(this.sessions.joined);
		for (const s of here) {
			const mine = joined.has(s.session) || this.joining.has(s.session);
			if (mine || s.ideConnected || this.declined.has(s.session)) continue;
			await this.join(s.session);
		}
	}

	/** The switch shows while there is something to follow, or to say it is off */
	private show(sessionsHere: boolean): void {
		if (!sessionsHere && this.enabled) {
			this.item.hide();
			return;
		}
		this.item.text = this.enabled ? "$(eye) Follow agent" : "$(eye-closed) Follow agent: off";
		this.item.tooltip = this.enabled
			? "This window joins the agent's debug sessions started in its folders. Click to stop following."
			: "This window does not join the agent's debug sessions by itself. Click to follow.";
		this.item.show();
	}
}

/** The folders this window has open, symlinks resolved, as a session's working directory is */
export function openFolders(): string[] {
	return (vscode.workspace.workspaceFolders ?? []).map((folder) => {
		try {
			return realpathSync(folder.uri.fsPath);
		} catch {
			return folder.uri.fsPath;
		}
	});
}
