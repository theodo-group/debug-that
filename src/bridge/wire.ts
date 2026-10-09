import type { DebugProtocol } from "@vscode/debugprotocol";
import type { Socket } from "bun";
import { MAX_REQUEST_SIZE } from "../constants.ts";

const HEADER_END = Buffer.from("\r\n\r\n");

/**
 * One IDE connection as DAP messages: Content-Length framed JSON, counted in
 * bytes both ways. Writes the socket cannot take yet wait for its drain, in
 * order, so a burst of events (a long stack, many breakpoints) arrives whole.
 */
export class DapWire {
	private input: Buffer = Buffer.alloc(0);
	private output: Buffer[] = [];
	private seq = 1;
	private closed = false;
	/** Closing once what is queued went out */
	private ending = false;

	constructor(
		private readonly socket: Socket<unknown>,
		private readonly onMessage: (message: DebugProtocol.ProtocolMessage) => void,
	) {}

	get isClosed(): boolean {
		return this.closed || this.ending;
	}

	/** Bytes the socket read; dispatches every message they complete */
	receive(chunk: Uint8Array): void {
		this.input = this.input.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.input, chunk]);
		while (!this.isClosed) {
			const headerEnd = this.input.indexOf(HEADER_END);
			if (headerEnd === -1) {
				if (this.input.length > MAX_REQUEST_SIZE) this.close();
				return;
			}
			const header = this.input.subarray(0, headerEnd).toString("ascii");
			const length = Number(/Content-Length:\s*(\d+)/i.exec(header)?.[1]);
			const start = headerEnd + HEADER_END.length;
			if (!Number.isInteger(length) || length > MAX_REQUEST_SIZE) {
				// Not DAP: nothing after this can be framed either
				this.close();
				return;
			}
			if (this.input.length < start + length) return;
			const body = this.input.subarray(start, start + length).toString("utf-8");
			this.input = this.input.subarray(start + length);
			let message: DebugProtocol.ProtocolMessage;
			try {
				message = JSON.parse(body);
			} catch {
				continue; // A malformed message is skipped; the frame around it was sound
			}
			this.onMessage(message);
		}
	}

	respond(request: DebugProtocol.Request, body?: unknown): void {
		const response: DebugProtocol.Response = {
			seq: this.seq++,
			type: "response",
			request_seq: request.seq,
			command: request.command,
			success: true,
		};
		if (body !== undefined) response.body = body;
		this.write(response);
	}

	/** A failed request; `showUser` puts the message in front of the IDE user */
	fail(request: DebugProtocol.Request, message: string, showUser = true): void {
		const response: DebugProtocol.ErrorResponse = {
			seq: this.seq++,
			type: "response",
			request_seq: request.seq,
			command: request.command,
			success: false,
			message,
			// No variables given, so any {name} in the message shows as written
			body: { error: { id: 1, format: message, showUser } },
		};
		this.write(response);
	}

	event(event: string, body?: unknown): void {
		const message: DebugProtocol.Event = { seq: this.seq++, type: "event", event };
		if (body !== undefined) message.body = body;
		this.write(message);
	}

	/** The socket can take more: sends what waited */
	drain(): void {
		while (this.output.length > 0 && !this.closed) {
			const next = this.output[0] as Buffer;
			const written = this.socket.write(next);
			if (written < 0) {
				this.end();
				return;
			}
			if (written < next.length) {
				this.output[0] = next.subarray(written);
				return;
			}
			this.output.shift();
		}
		if (this.ending && this.output.length === 0) this.end();
	}

	/** Closes once what is queued (a last response, a terminated event) went out */
	close(): void {
		if (this.closed || this.ending) return;
		this.ending = true;
		this.drain();
	}

	private end(): void {
		this.closed = true;
		this.output = [];
		try {
			this.socket.end();
		} catch {
			// Already gone
		}
	}

	/** Called when the socket closed from the other side */
	closedByPeer(): void {
		this.closed = true;
		this.output = [];
	}

	private write(message: DebugProtocol.ProtocolMessage): void {
		if (this.closed || this.ending) return;
		const json = Buffer.from(JSON.stringify(message), "utf-8");
		this.output.push(Buffer.concat([Buffer.from(`Content-Length: ${json.length}\r\n\r\n`), json]));
		if (this.output.length === 1) this.drain();
	}
}
