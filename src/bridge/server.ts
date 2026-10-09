import { existsSync, unlinkSync } from "node:fs";
import type { Socket } from "bun";
import { getDapSocketPath } from "../daemon/paths.ts";
import type { Logger } from "../logger/index.ts";
import type { Session } from "../session/session.ts";
import { IdeConnection, type SessionHost } from "./connection.ts";
import { DapWire } from "./wire.ts";

/** What the daemon does for the bridge; the bridge adds waiting for a session */
export type DaemonHost = Omit<SessionHost, "nextSession">;

interface Peer {
	wire: DapWire;
	ide: IdeConnection;
}

/**
 * The daemon's session over the Debug Adapter Protocol, on a Unix socket
 * next to the CLI's (`<session>.dap.sock`). An IDE that connects drives the
 * same session the agent drives with `dbg`, and each sees what the other
 * does. One IDE at a time: a new connection takes over from the last.
 */
export class DapBridge {
	private listener: ReturnType<typeof Bun.listen<Peer | undefined>> | null = null;
	private peer: Peer | null = null;
	private waiters = new Set<(session: Session) => void>();
	readonly path: string;
	private readonly host: SessionHost;

	constructor(
		daemon: DaemonHost,
		private readonly log: Logger<"bridge">,
	) {
		this.path = getDapSocketPath(daemon.name);
		this.host = { ...bindAll(daemon), nextSession: (signal) => this.nextSession(signal) };
	}

	get ideConnected(): boolean {
		return this.peer !== null;
	}

	start(): void {
		if (existsSync(this.path)) unlinkSync(this.path);
		const bridge = this;
		this.listener = Bun.listen<Peer | undefined>({
			unix: this.path,
			socket: {
				open(socket) {
					socket.data = bridge.connect(socket);
				},
				data(socket, chunk) {
					socket.data?.wire.receive(chunk);
				},
				drain(socket) {
					socket.data?.wire.drain();
				},
				close(socket) {
					if (socket.data) bridge.disconnected(socket.data);
				},
				error(_socket, error) {
					bridge.log.warn("socket.error", { error: error.message });
				},
			},
		});
		this.log.info("listening", { path: this.path });
	}

	stop(): void {
		this.peer?.ide.terminate();
		this.peer?.wire.close();
		this.peer = null;
		this.listener?.stop(true);
		this.listener = null;
		if (existsSync(this.path)) unlinkSync(this.path);
	}

	/**
	 * The daemon made a session for a new target. An IDE waiting for one gets
	 * it once the target is reached, so its breakpoints go to a live session.
	 */
	sessionCreated(session: Session): void {
		// Subscribed whether anyone waits yet or not: an IDE may come while it starts
		const off = session.events.on("started", () => {
			off();
			const waiters = [...this.waiters];
			this.waiters.clear();
			for (const resolve of waiters) resolve(session);
		});
	}

	/** Shows what the agent does in the IDE's debug console */
	activity(text: string): void {
		if (this.peer?.ide.isLive) this.peer.ide.console(`[dbg] ${text}`);
	}

	private connect(socket: Socket<Peer | undefined>): Peer {
		const previous = this.peer;
		let released = Promise.resolve();
		if (previous) {
			this.log.info("ide.replaced", {});
			previous.ide.terminate();
			released = previous.ide.closed();
			previous.wire.close(); // Its close callback can run right here
		}
		const peer = {} as Peer;
		peer.wire = new DapWire(socket as Socket<unknown>, (message) => {
			void peer.ide.handle(message);
		});
		peer.ide = new IdeConnection(peer.wire, this.host, this.log, released);
		this.peer = peer;
		this.log.info("ide.connected", {});
		return peer;
	}

	private disconnected(peer: Peer): void {
		peer.wire.closedByPeer();
		void peer.ide.closed();
		if (this.peer === peer) this.peer = null;
		this.log.info("ide.disconnected", {});
	}

	private nextSession(signal: AbortSignal): Promise<Session> {
		return new Promise((resolve, reject) => {
			const waiter = (session: Session) => {
				signal.removeEventListener("abort", abort);
				resolve(session);
			};
			const abort = () => {
				this.waiters.delete(waiter);
				reject(new Error("The IDE left before a program started"));
			};
			if (signal.aborted) return abort();
			signal.addEventListener("abort", abort, { once: true });
			this.waiters.add(waiter);
		});
	}
}

/** The host's methods, callable apart from it */
function bindAll(daemon: DaemonHost): DaemonHost {
	return {
		name: daemon.name,
		current: () => daemon.current(),
		launch: (command, options) => daemon.launch(command, options),
		attach: (target, options) => daemon.attach(target, options),
		stop: () => daemon.stop(),
	};
}
