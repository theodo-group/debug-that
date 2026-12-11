import { describe, expect, test } from "bun:test";
import { CdpSession } from "../../../src/cdp/session.ts";

describe("attach by pid", () => {
	test("opens the inspector of a Node.js program started without one", async () => {
		const node = Bun.spawn(
			[
				"node",
				"-e",
				"globalThis.ticks = 0; setInterval(() => { globalThis.ticks++; }, 10); console.log('up')",
			],
			{ stdout: "pipe", stderr: "ignore" },
		);
		// Until Node.js is up, the signal that opens its inspector ends it instead
		await node.stdout.getReader().read();
		const session = new CdpSession("test-attach-pid");
		try {
			const attached = await session.attach(`pid:${node.pid}`);
			expect(attached.target?.pid).toBe(node.pid);
			expect(session.getStatus().state).toBe("running");
			const result = await session.eval("typeof ticks");
			expect(result.value).toContain("number");
		} finally {
			await session.stop();
		}
		// Attached, not launched: the program goes on
		expect(node.exitCode).toBeNull();
		node.kill();
	});

	test("a process that is not Node.js is left alone, with what to do instead", async () => {
		const sleeper = Bun.spawn(["sleep", "30"]);
		const session = new CdpSession("test-attach-pid-other");
		try {
			await expect(session.attach(`pid:${sleeper.pid}`)).rejects.toMatchObject({
				next: `dbg attach pid:${sleeper.pid} --runtime lldb for its native side, or start it with --inspect`,
			});
			// The signal that opens Node's inspector would have ended it
			expect(sleeper.exitCode).toBeNull();
		} finally {
			await session.stop();
			sleeper.kill();
		}
	});

	test("no such process says so", async () => {
		const session = new CdpSession("test-attach-pid-none");
		await expect(session.attach("pid:99999999")).rejects.toThrow("No process 99999999 runs");
		await session.stop();
	});
});
