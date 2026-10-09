import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import type { Socket } from "bun";
import { MAX_REQUEST_SIZE } from "../constants.ts";
import type { Logger } from "../logger/index.ts";
import {
	type DaemonRequest,
	DaemonRequestSchema,
	type DaemonResponse,
} from "../protocol/messages.ts";
import { extractLines } from "../util/line-buffer.ts";
import { tryNext, UserError } from "../util/user-error.ts";
import { ensureSocketDir, getLockPath, getSocketPath } from "./paths.ts";

type RequestHandler = (req: DaemonRequest) => Promise<DaemonResponse>;

type SocketData = {
	buffer: string;
	pendingWrite: Buffer | null;
	pendingOffset: number;
};

export class DaemonServer {
	private session: string;
	private idleTimeout: number;
	private idleTimer: ReturnType<typeof setTimeout> | null = null;
	private keepAlive: (() => boolean) | undefined;
	private onIdle: (() => void) | undefined;
	private handler: RequestHandler | null = null;
	private listener: ReturnType<typeof Bun.listen> | null = null;
	private socketPath: string;
	private lockPath: string;
	private logger: Logger<"daemon">;

	constructor(
		session: string,
		options: {
			idleTimeout: number;
			logger: Logger<"daemon">;
			/** While this returns true the idle timer re-arms instead of stopping the daemon */
			keepAlive?: () => boolean;
			/** Runs once the idle timeout released the session name: ends the daemon */
			onIdle?: () => void;
		},
	) {
		this.session = session;
		this.idleTimeout = options.idleTimeout;
		this.keepAlive = options.keepAlive;
		this.onIdle = options.onIdle;
		this.socketPath = getSocketPath(session);
		this.lockPath = getLockPath(session);
		this.logger = options.logger;
	}

	onRequest(handler: RequestHandler): void {
		this.handler = handler;
	}

	async start(): Promise<void> {
		ensureSocketDir();

		// Check for existing lock file with a running process
		if (existsSync(this.lockPath)) {
			const existingPid = parseInt(await Bun.file(this.lockPath).text(), 10);
			if (!Number.isNaN(existingPid) && isProcessRunning(existingPid)) {
				throw new Error(
					`Daemon already running for session "${this.session}" (pid ${existingPid})`,
				);
			}
			// Stale lock file, clean up
			unlinkSync(this.lockPath);
		}

		// Remove stale socket file
		if (existsSync(this.socketPath)) {
			unlinkSync(this.socketPath);
		}

		// Write lock file with our PID
		writeFileSync(this.lockPath, String(process.pid));

		const server = this;

		this.listener = Bun.listen<SocketData>({
			unix: this.socketPath,
			socket: {
				open(socket) {
					socket.data = { buffer: "", pendingWrite: null, pendingOffset: 0 };
				},
				data(socket, data) {
					socket.data.buffer += data.toString();

					// Guard against unbounded buffer growth (max 1MB)
					if (socket.data.buffer.length > MAX_REQUEST_SIZE) {
						server.sendResponse(socket, {
							ok: false,
							error: "Request too large (max 1MB)",
						});
						socket.data.buffer = "";
						return;
					}

					const { lines, remaining } = extractLines(socket.data.buffer);
					socket.data.buffer = remaining;
					for (const line of lines) {
						server.handleMessage(socket, line);
					}
				},
				drain(socket) {
					// Continue writing any pending data
					server.flushPending(socket);
				},
				close() {},
				error(_socket, error) {
					server.logger.error("socket.error", { message: error.message });
					console.error(`[daemon] socket error: ${error.message}`);
				},
			},
		});

		this.resetIdleTimer();
	}

	private flushPending(socket: Socket<SocketData>): void {
		const data = socket.data;
		if (!data.pendingWrite) return;

		while (data.pendingOffset < data.pendingWrite.length) {
			const written = socket.write(data.pendingWrite.subarray(data.pendingOffset));
			if (written === 0) {
				// Still full — drain will call us again
				return;
			}
			data.pendingOffset += written;
		}

		// All data flushed
		data.pendingWrite = null;
		data.pendingOffset = 0;
		socket.end();
	}

	private sendResponse(socket: Socket<SocketData>, response: DaemonResponse): void {
		const payload = Buffer.from(`${JSON.stringify(response)}\n`);
		const written = socket.write(payload);
		if (written < payload.length) {
			// Partial write — store remainder for drain
			socket.data.pendingWrite = payload;
			socket.data.pendingOffset = written;
		} else {
			socket.end();
		}
	}

	private async handleMessage(socket: Socket<SocketData>, line: string): Promise<void> {
		let json: Record<string, unknown>;
		try {
			json = JSON.parse(line);
		} catch {
			this.logger.info("socket.invalid-json", { line });
			this.sendResponse(socket, { ok: false, error: "Invalid JSON" });
			return;
		}

		const parsed = DaemonRequestSchema.safeParse(json);
		if (!parsed.success) {
			const cmd =
				json && typeof json === "object" && typeof json.cmd === "string" ? json.cmd : undefined;

			const response = cmd
				? {
						ok: false,
						error: `Unknown command: ${cmd}`,
						suggestion: tryNext("dbg --help"),
					}
				: {
						ok: false,
						error: "Invalid request: must have { cmd: string, args: object }",
					};

			this.sendResponse(socket, response);
			return;
		}
		const request: DaemonRequest = parsed.data;
		// Asking how the session is (an editor watching it) is not using it
		if (request.cmd !== "status") this.resetIdleTimer();

		if (!this.handler) {
			this.logger.error("socket.no-handler", { message: "No request handler registered" });
			this.sendResponse(socket, { ok: false, error: "No request handler registered" });
			return;
		}

		try {
			const response = await this.handler(request);
			this.sendResponse(socket, response);
		} catch (err) {
			this.logger.error("socket.handler-error", { error: String(err) });
			this.sendResponse(socket, {
				ok: false,
				error: err instanceof Error ? err.message : String(err),
				suggestion: err instanceof UserError ? tryNext(err.next) : undefined,
			});
		}
	}

	resetIdleTimer(): void {
		if (this.idleTimer) {
			clearTimeout(this.idleTimer);
		}
		if (this.idleTimeout > 0) {
			this.idleTimer = setTimeout(() => {
				if (this.keepAlive?.()) {
					this.resetIdleTimer();
					return;
				}
				this.logger.info("daemon.idle", { timeoutSec: this.idleTimeout });
				this.stop();
				this.onIdle?.();
			}, this.idleTimeout * 1000);
		}
	}

	async stop(): Promise<void> {
		this.release({ closeConnections: true });
	}

	/**
	 * Frees the session name: no new connections, socket and lock removed, so
	 * the next command starts a fresh daemon instead of reaching this one.
	 * Without closeConnections, replies already in flight still go out.
	 */
	release(options: { closeConnections: boolean }): void {
		if (this.idleTimer) {
			clearTimeout(this.idleTimer);
			this.idleTimer = null;
		}

		if (this.listener) {
			this.listener.stop(options.closeConnections);
			this.listener = null;
		}

		// Clean up socket and lock files
		if (existsSync(this.socketPath)) {
			unlinkSync(this.socketPath);
		}
		if (existsSync(this.lockPath)) {
			unlinkSync(this.lockPath);
		}
	}
}

function isProcessRunning(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}
