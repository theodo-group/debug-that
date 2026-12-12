import { describe, expect, test } from "bun:test";
import { CdpSession } from "../../src/cdp/session.ts";
import { childrenOf } from "../../src/util/child-processes.ts";
import { consoleShows } from "../helpers.ts";

const PARENT = "tests/fixtures/js/fork-parent.js";

async function withSessions(
	names: string[],
	fn: (...sessions: CdpSession[]) => Promise<void>,
): Promise<void> {
	const sessions = names.map((name) => new CdpSession(name));
	try {
		await fn(...sessions);
	} finally {
		for (const session of sessions.reverse()) await session.stop();
	}
}

/** The first child of the program, once it has started one */
async function firstChild(pid: number): Promise<number> {
	for (;;) {
		const child = childrenOf(pid)[0];
		if (child) return child.pid;
		await Bun.sleep(20);
	}
}

/** A program that starts processes of its own, debugged. Run per runtime. */
export function childProcessScenarios(runtime: "node" | "bun"): void {
	describe(`child processes (${runtime})`, () => {
		test("a child the program forks runs as it does without a debugger", () =>
			withSessions([`test-child-runs-${runtime}`], async (session) => {
				await session.launch([runtime, PARENT], { brk: false });
				// The child inherits how its parent was started; held for a debugger, it would never answer
				await consoleShows(session, ["child says 42"]);
			}));

		test.if(runtime === "node")(
			"held on request, a child is debugged from its first line by its pid",
			() =>
				withSessions([`test-child-held-parent`, `test-child-held-child`], async (parent, child) => {
					const launched = await parent.launch([runtime, PARENT], { brk: false, children: true });
					const pid = await firstChild(launched.pid);

					await child.attach(`pid:${pid}`);
					await child.waitForState("paused");
					expect(child.getStack()[0]?.file).toContain("fork-child.js");

					await child.setBreakpoint("tests/fixtures/js/fork-child.js", 4);
					await child.continue();
					await child.waitForState("paused");
					expect(child.getStack()[0]?.line).toBe(4);
					expect(child.getStatus().pid).toBe(pid);
				}),
		);

		test.if(runtime === "bun")("holding children is refused where it cannot be done", () =>
			withSessions([`test-child-held-bun`], async (session) => {
				await expect(session.launch([runtime, PARENT], { children: true })).rejects.toThrow(
					"on Node.js only",
				);
			}),
		);
	});
}
