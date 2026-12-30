import { describe, expect, test } from "bun:test";
import type net from "node:net";
import { PassThrough } from "node:stream";
import { DapClient } from "../../src/dap/client.ts";
import { type DapTransport, StdioTransport, TcpTransport } from "../../src/dap/transport.ts";

/** What an adapter sends when the program prints `output`, then stops at a breakpoint */
function printThenStop(output: string): Buffer {
	const frame = (event: string, body: unknown) => {
		const json = JSON.stringify({ seq: 0, type: "event", event, body });
		return `Content-Length: ${Buffer.byteLength(json)}\r\n\r\n${json}`;
	};
	return Buffer.from(
		frame("output", { category: "stdout", output }) +
			frame("stopped", { reason: "breakpoint", threadId: 1 }),
	);
}

/** The bytes in two chunks, cut after the first byte of `character` */
function splitInside(bytes: Buffer, character: string): Buffer[] {
	const cut = bytes.indexOf(character) + 1;
	return [bytes.subarray(0, cut), bytes.subarray(cut)];
}

/** An adapter process that writes the chunks to its stdout, apart enough to be read one by one */
function stdioAdapter(chunks: Buffer[]): DapTransport {
	const script = `
		for (const chunk of process.argv.slice(1)) {
			process.stdout.write(Buffer.from(chunk, "base64"));
			await Bun.sleep(100);
		}
		setTimeout(() => {}, 5000);
	`;
	const args = chunks.map((chunk) => chunk.toString("base64"));
	return new StdioTransport(
		Bun.spawn([process.execPath, "-e", script, ...args], {
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		}),
	);
}

/** A socket that reads exactly these chunks: a real one may join them */
function tcpAdapter(chunks: Buffer[]): DapTransport {
	const socket = new PassThrough();
	for (const chunk of chunks) socket.write(chunk);
	return new TcpTransport(socket as unknown as net.Socket);
}

describe.each([
	["StdioTransport", stdioAdapter],
	["TcpTransport", tcpAdapter],
])("DapClient over %s", (_name, adapter) => {
	async function expectPrintedThenStopped(chunks: Buffer[], output: string): Promise<void> {
		const dap = new DapClient(adapter(chunks));
		let printed: string | undefined;
		dap.on("output", (body) => {
			printed = body.output;
		});
		try {
			const stopped = await dap.waitForEvent("stopped", 2000);
			expect(stopped.reason).toBe("breakpoint");
			expect(printed).toBe(output);
		} finally {
			dap.disconnect();
		}
	}

	test.each([
		"v done",
		"✔ done",
		"é 🙂 done",
	])('"stopped" arrives after the program prints "%s"', (output) =>
		expectPrintedThenStopped([printThenStop(output)], output));

	test("a character split between two chunks arrives whole", () =>
		expectPrintedThenStopped(splitInside(printThenStop("✔ done"), "✔"), "✔ done"));
});
