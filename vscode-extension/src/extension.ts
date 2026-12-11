import * as vscode from "vscode";
import { AdapterFactory } from "./adapter";
import { AgentBreakpoints } from "./agent-breakpoints";
import { attachTo, ConfigurationProvider, DEBUG_TYPE } from "./configuration";
import { getLogPath, runningSessions, status } from "./daemon";
import { SessionStatusBar } from "./status-bar";

/**
 * debug-that in VS Code: debug the program your agent debugs, together.
 * The daemon the agent's `dbg` commands talk to also speaks DAP; this
 * extension connects VS Code's debugger to it, so both drive one session.
 */
export function activate(context: vscode.ExtensionContext): void {
	const output = vscode.window.createOutputChannel("debug-that");
	const configurations = new ConfigurationProvider();
	context.subscriptions.push(
		output,
		vscode.debug.registerDebugConfigurationProvider(DEBUG_TYPE, configurations),
		vscode.debug.registerDebugConfigurationProvider(
			DEBUG_TYPE,
			configurations,
			vscode.DebugConfigurationProviderTriggerKind.Dynamic,
		),
		vscode.debug.registerDebugAdapterDescriptorFactory(DEBUG_TYPE, new AdapterFactory(output)),
		new AgentBreakpoints(),
		new SessionStatusBar(),
		vscode.commands.registerCommand("debug-that.attach", (session?: string) => attach(session)),
		vscode.commands.registerCommand("debug-that.openLog", () => openLog()),
	);
}

export function deactivate(): void {}

/** Joins an agent session: the one named, the only one, or the one picked */
async function attach(named?: string): Promise<void> {
	const session = named ?? (await pickSession("Debug the program of which agent session?"));
	if (!session) return;
	await vscode.debug.startDebugging(vscode.workspace.workspaceFolders?.[0], attachTo(session));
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
