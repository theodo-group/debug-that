import * as vscode from "vscode";
import { AdapterFactory } from "./adapter";
import { AgentBreakpoints } from "./agent-breakpoints";
import { ConfigurationProvider, DEBUG_TYPE } from "./configuration";
import { getLogPath, runningSessions, status } from "./daemon";
import { FollowAgent } from "./follow";
import { AgentSessions } from "./sessions";
import { SessionStatusBar } from "./status-bar";
import { WindowServer } from "./window-server";

/**
 * debug-that in VS Code: debug the program your agent debugs, together.
 * The daemon the agent's `dbg` commands talk to also speaks DAP; this
 * extension connects VS Code's debugger to it, so both drive one session.
 */
export function activate(context: vscode.ExtensionContext): void {
	const output = vscode.window.createOutputChannel("debug-that");
	const configurations = new ConfigurationProvider();
	const sessions = new AgentSessions();
	const follow = new FollowAgent(sessions);
	context.subscriptions.push(
		output,
		sessions,
		follow,
		vscode.debug.registerDebugConfigurationProvider(DEBUG_TYPE, configurations),
		vscode.debug.registerDebugConfigurationProvider(
			DEBUG_TYPE,
			configurations,
			vscode.DebugConfigurationProviderTriggerKind.Dynamic,
		),
		vscode.debug.registerDebugAdapterDescriptorFactory(DEBUG_TYPE, new AdapterFactory(output)),
		new AgentBreakpoints(),
		new SessionStatusBar(sessions),
		new WindowServer(sessions, follow, output),
		vscode.commands.registerCommand("debug-that.attach", (session?: string) =>
			attach(follow, session),
		),
		vscode.commands.registerCommand("debug-that.toggleFollow", () => follow.toggle()),
		vscode.commands.registerCommand("debug-that.openLog", () => openLog()),
	);
}

export function deactivate(): void {}

/** Joins an agent session: the one named, the only one, or the one picked */
async function attach(follow: FollowAgent, named?: string): Promise<void> {
	const session = named ?? (await pickSession("Debug the program of which agent session?"));
	if (!session) return;
	await follow.join(session);
}

async function openLog(): Promise<void> {
	const session = await pickSession("Open the log of which session?");
	if (!session) return;
	const document = await vscode.workspace.openTextDocument(getLogPath(session));
	await vscode.window.showTextDocument(document);
}

async function pickSession(placeHolder: string): Promise<string | undefined> {
	const sessions = runningSessions();
	if (sessions.length === 0) {
		return vscode.window.showInputBox({
			prompt:
				"No agent session runs yet. Attach to this one, and wait for the agent to launch a program:",
			value: "default",
		});
	}
	if (sessions.length === 1) return sessions[0];
	const items = await Promise.all(
		sessions.map(async (name) => {
			const s = await status(name);
			const detail = s?.command ? `${s.state} — ${s.command}` : (s?.state ?? "not answering");
			return { label: name, description: detail };
		}),
	);
	return (await vscode.window.showQuickPick(items, { placeHolder }))?.label;
}
