import * as vscode from "vscode";
import { bridgeOf, type Cli, findCli, getDapSocketPath, startDaemon, tooOld } from "./daemon";

/**
 * Connects a debug session to the daemon's DAP socket, the bridge to the
 * session the agent drives. A daemon that runs (the agent started it) is
 * all it needs; with none, it starts one, which needs the debug-that CLI.
 */
export class AdapterFactory implements vscode.DebugAdapterDescriptorFactory {
	constructor(private readonly output: vscode.OutputChannel) {}

	async createDebugAdapterDescriptor(
		debugSession: vscode.DebugSession,
	): Promise<vscode.DebugAdapterDescriptor> {
		const session = String(debugSession.configuration.session ?? "default");
		const socket = getDapSocketPath(session);
		const bridge = await bridgeOf(session);
		// The agent's own daemon: starting another would not make it shareable
		if (bridge === "too-old") throw tooOld(session);
		if (bridge === "none") {
			const workspace = debugSession.workspaceFolder?.uri.fsPath;
			const cli = findCli(configuredCli(workspace), workspace);
			if (!cli) {
				throw new Error(
					'debug-that is not installed where VS Code can find it. Install it (npm i -g debug-that), or set "debug-that.command".',
				);
			}
			this.output.appendLine(
				`[${session}] starting the daemon: ${cli.command} ${cli.args.join(" ")}`,
			);
			await startDaemon(cli, session, workspace);
		}
		this.output.appendLine(`[${session}] connecting to ${socket}`);
		return new vscode.DebugAdapterNamedPipeServer(socket);
	}
}

/** The CLI the settings name, ${workspaceFolder} filled in (VS Code does not, in settings) */
function configuredCli(workspace: string | undefined): Cli | null {
	const settings = vscode.workspace.getConfiguration("debug-that");
	const fill = (value: string) =>
		// biome-ignore lint/suspicious/noTemplateCurlyInString: VS Code's variable, as users write it
		workspace ? value.replaceAll("${workspaceFolder}", workspace) : value;
	const command = settings.get<string>("command", "");
	if (!command) return null;
	return { command: fill(command), args: settings.get<string[]>("args", []).map(fill) };
}
