import { mkdirSync, unlinkSync } from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import * as vscode from "vscode";
import type { IdeWindowInfo, IdeWindowRequest, IdeWindowResponse } from "../../src/bridge/protocol";
import { getIdeSocketDir } from "../../src/daemon/paths";
import { type FollowAgent, openFolders } from "./follow";
import type { AgentSessions } from "./sessions";

/**
 * This window, for the dbg CLI to find: a socket of its own on which it
 * says what it has open and joins a session when asked (`dbg ide attach`).
 */
export class WindowServer implements vscode.Disposable {
	private readonly server: net.Server;
	private readonly socketPath: string;

	constructor(
		private readonly sessions: AgentSessions,
		private readonly follow: FollowAgent,
		private readonly output: vscode.OutputChannel,
	) {
		const dir = getIdeSocketDir();
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		// One per window: an extension host is one process
		this.socketPath = path.join(dir, `${process.pid}.sock`);
		try {
			unlinkSync(this.socketPath);
		} catch {
			// Nothing left by a process that had this pid before
		}
		this.server = net.createServer((connection) => this.serve(connection));
		this.server.on("error", (error) => output.appendLine(`dbg ide: ${error.message}`));
		this.server.listen(this.socketPath);
	}

	dispose(): void {
		this.server.close();
		try {
			unlinkSync(this.socketPath);
		} catch {
			// Already gone
		}
	}

	private serve(connection: net.Socket): void {
		let received = "";
		connection.on("error", () => connection.destroy());
		connection.on("data", (chunk) => {
			received += chunk.toString("utf-8");
			const end = received.indexOf("\n");
			if (end === -1) return;
			void this.answer(received.slice(0, end)).then((response) => {
				connection.end(`${JSON.stringify(response)}\n`);
			});
		});
	}

	private async answer(line: string): Promise<IdeWindowResponse> {
		let request: IdeWindowRequest;
		try {
			request = JSON.parse(line) as IdeWindowRequest;
		} catch {
			return { ok: false, error: "not a request" };
		}
		switch (request.cmd) {
			case "info":
				return { ok: true, data: this.info() };
			case "attach": {
				this.output.appendLine(`dbg ide attach: joining session "${request.session}"`);
				try {
					const joined = await this.follow.join(request.session);
					return joined ? { ok: true } : { ok: false, error: "the debug session did not start" };
				} catch (error) {
					return { ok: false, error: error instanceof Error ? error.message : String(error) };
				}
			}
			default:
				return { ok: false, error: "unknown request: update the debug-that extension" };
		}
	}

	private info(): IdeWindowInfo {
		return {
			editor: vscode.env.appName,
			folders: openFolders(),
			sessions: this.sessions.joined,
			follow: this.follow.enabled,
		};
	}
}
