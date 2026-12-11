import { describe, expect, test } from "bun:test";
import { pidOf, resolveAttach } from "../../src/session/attach-target.ts";

/** What `dbg attach <target>` names, and as what a process is debugged */
describe("attach target", () => {
	test("a bare number is the pid of a running process, debugged as what it runs", async () => {
		const sleeper = Bun.spawn(["sleep", "30"]);
		try {
			expect(await resolveAttach(String(sleeper.pid), undefined)).toEqual({
				target: `pid:${sleeper.pid}`,
				runtime: "lldb",
			});
		} finally {
			sleeper.kill();
		}
	});

	test("a bare number something listens on is a port, the runtime left as told", async () => {
		const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
		try {
			expect(await resolveAttach(String(server.port), undefined)).toEqual({
				target: String(server.port),
				runtime: undefined,
			});
			expect(await resolveAttach(String(server.port), "python")).toEqual({
				target: String(server.port),
				runtime: "python",
			});
		} finally {
			server.stop(true);
		}
	});

	test("--runtime decides over what the process runs", async () => {
		const node = Bun.spawn(["node", "-e", "setInterval(() => {}, 1000)"]);
		try {
			expect((await resolveAttach(`pid:${node.pid}`, undefined)).runtime).toBe("node");
			expect((await resolveAttach(`pid:${node.pid}`, "lldb")).runtime).toBe("lldb");
		} finally {
			node.kill();
		}
	});

	test("a runtime that takes a debugger only at its start says how to start it", async () => {
		const bun = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"]);
		try {
			await expect(resolveAttach(`pid:${bun.pid}`, undefined)).rejects.toThrow("runs Bun");
			// Its native side is another matter
			expect((await resolveAttach(`pid:${bun.pid}`, "lldb")).runtime).toBe("lldb");
		} finally {
			bun.kill();
		}
	});

	test("addresses and URLs pass as they are", async () => {
		for (const target of ["ws://127.0.0.1:9229/abc", "localhost:5005"]) {
			expect(await resolveAttach(target, "java")).toEqual({ target, runtime: "java" });
		}
	});

	test("a pid nothing runs under is said so", async () => {
		await expect(resolveAttach("pid:99999999", undefined)).rejects.toThrow("No process 99999999");
		expect(pidOf("pid:42")).toBe(42);
		expect(pidOf("42")).toBeNull();
	});
});
