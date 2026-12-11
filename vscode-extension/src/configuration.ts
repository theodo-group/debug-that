import * as path from "node:path";
import * as vscode from "vscode";
import {
	EXTENSION_ARGUMENT,
	EXTENSION_PROTOCOL,
	WORKSPACE_FOLDERS_ARGUMENT,
} from "../../src/bridge/protocol";
import { runningSessions } from "./daemon";

export const DEBUG_TYPE = "debug-that";

/**
 * Fills in what a debug-that configuration leaves out, and offers one
 * attach configuration per agent session running, in the Run and Debug
 * view's list, without a launch.json.
 */
export class ConfigurationProvider implements vscode.DebugConfigurationProvider {
	resolveDebugConfiguration(
		folder: vscode.WorkspaceFolder | undefined,
		config: vscode.DebugConfiguration,
	): vscode.DebugConfiguration {
		// F5 without a launch.json: join the agent's session
		if (!config.type && !config.request && !config.name) {
			const [only] = runningSessions();
			return this.resolveDebugConfiguration(folder, attachTo(only ?? "default"));
		}
		const resolved: vscode.DebugConfiguration = {
			...config,
			session: config.session || "default",
			// Tells the bridge it talks to this extension, which takes the agent's breakpoints in full
			[EXTENSION_ARGUMENT]: EXTENSION_PROTOCOL,
			[WORKSPACE_FOLDERS_ARGUMENT]: (vscode.workspace.workspaceFolders ?? []).map(
				(f) => f.uri.fsPath,
			),
		};
		const cwd = folder?.uri.fsPath;
		if (resolved.request === "launch" && typeof resolved.program === "string" && cwd) {
			if (!path.isAbsolute(resolved.program)) resolved.program = path.join(cwd, resolved.program);
		}
		return resolved;
	}

	provideDebugConfigurations(): vscode.DebugConfiguration[] {
		return runningSessions().map(attachTo);
	}
}

export function attachTo(session: string): vscode.DebugConfiguration {
	return {
		type: DEBUG_TYPE,
		request: "attach",
		name: `Agent session "${session}"`,
		session,
	};
}
