import { describe, expect, test } from "bun:test";
import { DapSession } from "../../../src/dap/session.ts";
import { HAS_LLDB } from "./has-lldb.ts";

const NODE = Bun.which("node");
/** Attaching to a process this one did not start is refused on locked-down Linux (ptrace_scope) */
const CAN_ATTACH = HAS_LLDB && NODE !== null && process.platform === "darwin";

describe.skipIf(!CAN_ATTACH)("LLDB attach", () => {
	test("breaks in the C++ of a running node, and leaves it running on stop", async () => {
		const node = Bun.spawn([NODE ?? "node", "-e", "setInterval(() => {}, 20)"], {
			stdout: "ignore",
			stderr: "ignore",
		});
		const session = new DapSession("lldb-test-attach-node", "lldb");
		try {
			await session.attach(String(node.pid));
			expect(session.getStatus().state).toBe("running");

			// libuv's timer loop: the interval above runs it every 20ms
			await session.setFunctionBreakpoint("uv__run_timers");
			await session.waitUntilStopped({ timeoutMs: 10_000, throwOnTimeout: true });
			expect(session.getStatus().state).toBe("paused");
			const snapshot = await session.buildState({ stack: true, code: true });
			expect(snapshot.stack?.[0]?.functionName).toContain("uv__run_timers");
			// node ships without debug info: the source is the function's disassembly
			expect(snapshot.source?.lines?.[0]?.text).toMatch(/^0x[0-9a-f]+: /);
		} finally {
			await session.stop();
		}
		// Attached, not launched: the program is not dbg's to end
		expect(node.killed).toBe(false);
		expect(node.exitCode).toBeNull();
		node.kill();
	}, 30_000);

	test("a runtime that cannot attach says what to do instead", async () => {
		const session = new DapSession("lldb-test-attach-refused", "codelldb");
		await expect(session.attach("1")).rejects.toMatchObject({
			next: "dbg launch --runtime codelldb <program>",
		});
	});
});
