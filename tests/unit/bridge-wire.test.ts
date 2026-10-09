import { describe, expect, test } from "bun:test";
import type { DebugProtocol } from "@vscode/debugprotocol";
import type { Socket } from "bun";
import { DapWire } from "../../src/bridge/wire.ts";

/** A socket that takes at most `room` bytes per write, as a full one does */
class FakeSocket {
	written: Buffer[] = [];
	ended = false;
	room = Number.POSITIVE_INFINITY;

	write(data: Buffer): number {
		const n = Math.min(this.room, data.length);
		this.written.push(Buffer.from(data.subarray(0, n)));
		return n;
	}

	end(): void {
		this.ended = true;
	}

	text(): string {
		return Buffer.concat(this.written).toString("utf-8");
	}
}

function frame(message: unknown): Buffer {
	const body = Buffer.from(JSON.stringify(message), "utf-8");
	return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]);
}

function wire(): { wire: DapWire; socket: FakeSocket; received: DebugProtocol.ProtocolMessage[] } {
	const socket = new FakeSocket();
	const received: DebugProtocol.ProtocolMessage[] = [];
	const w = new DapWire(socket as unknown as Socket<unknown>, (m) => received.push(m));
	return { wire: w, socket, received };
}

const request = (seq: number, command: string, args?: unknown) => ({
	seq,
	type: "request",
	command,
	arguments: args,
});

describe("DapWire: reading", () => {
	test("a message split anywhere, multibyte text included, arrives whole", () => {
		const { wire: w, received } = wire();
		const bytes = frame(request(1, "evaluate", { expression: "'é ✓ 🙂'" }));
		for (let i = 0; i < bytes.length; i += 3) w.receive(bytes.subarray(i, i + 3));
		expect(received).toEqual([request(1, "evaluate", { expression: "'é ✓ 🙂'" })]);
	});

	test("several messages in one chunk each arrive, in order", () => {
		const { wire: w, received } = wire();
		w.receive(Buffer.concat([frame(request(1, "threads")), frame(request(2, "stackTrace"))]));
		expect(received.map((m) => m.seq)).toEqual([1, 2]);
	});

	test("a malformed body is skipped; the next message still arrives", () => {
		const { wire: w, received } = wire();
		const bad = Buffer.from("Content-Length: 5\r\n\r\n{nope");
		w.receive(Buffer.concat([bad, frame(request(2, "threads"))]));
		expect(received.map((m) => m.seq)).toEqual([2]);
	});

	test("something that is not DAP closes the connection", () => {
		const { wire: w, socket } = wire();
		w.receive(Buffer.from("GET / HTTP/1.1\r\nHost: x\r\n\r\n"));
		expect(socket.ended).toBe(true);
		expect(w.isClosed).toBe(true);
	});
});

describe("DapWire: writing", () => {
	test("responses, failures and events are framed with byte lengths", () => {
		const { wire: w, socket } = wire();
		const req = request(7, "evaluate") as DebugProtocol.Request;
		w.respond(req, { result: "é" });
		w.fail(req, "Nope: {x}");
		w.event("stopped", { reason: "step" });
		const parts = socket
			.text()
			.split(/Content-Length: \d+\r\n\r\n/)
			.filter(Boolean);
		const messages = parts.map((p) => JSON.parse(p));
		expect(messages[0]).toMatchObject({
			type: "response",
			request_seq: 7,
			success: true,
			body: { result: "é" },
		});
		expect(messages[1]).toMatchObject({
			success: false,
			message: "Nope: {x}",
			body: { error: { format: "Nope: {x}", showUser: true } },
		});
		expect(messages[2]).toMatchObject({ type: "event", event: "stopped" });
		expect(messages.map((m) => m.seq)).toEqual([1, 2, 3]);
		const first = Buffer.concat(socket.written)
			.toString("utf-8")
			.match(/Content-Length: (\d+)/)?.[1];
		expect(Number(first)).toBe(Buffer.byteLength(parts[0] ?? "", "utf-8"));
	});

	test("what a full socket cannot take waits for its drain, in order", () => {
		const { wire: w, socket } = wire();
		socket.room = 10;
		w.event("output", { output: "first" });
		w.event("output", { output: "second" });
		expect(socket.text().length).toBe(10);
		// Each drain the socket signals takes another 10 bytes
		for (let i = 0; i < 20; i++) w.drain();
		const outputs = [...socket.text().matchAll(/"output":"(\w+)"/g)].map((m) => m[1]);
		expect(outputs).toEqual(["first", "second"]);
	});

	test("nothing is written once closed", () => {
		const { wire: w, socket } = wire();
		w.close();
		w.event("terminated");
		expect(socket.written).toEqual([]);
	});
});
