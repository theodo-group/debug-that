import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import type { DebugProtocol } from "@vscode/debugprotocol";
import { type AgentBreakpointBody, TestIde, withCoDebugging } from "../../ide-harness.ts";

/** What changes while an editor is attached, or between two of its visits */
describe("IDE bridge: things that arrive late", () => {
	test("a source map paired during a pause: the editor reads the stack again, in the source", () => {
		const script = resolve("tests/fixtures/sourcemap/app.js");
		return withCoDebugging("late-map", ["node", script], async (agent, ide) => {
			await ide.start("attach", { __debugThatExtension: 1 });
			await ide.stopAtStart();
			expect((await ide.topFrame()).source?.path).toBe(script);

			const invalidated = ide.next<DebugProtocol.InvalidatedEvent["body"]>("invalidated");
			await agent.run("sourcemap", script, "--map", resolve("tests/fixtures/ts/dist/app.js.map"));
			expect((await invalidated).areas).toEqual(["stacks"]);
			expect((await ide.topFrame()).source?.name).toContain("app.ts");
		});
	});

	test("an editor that left while the program ran comes back to it running", () => {
		const script = resolve("tests/fixtures/js/live-app.js");
		return withCoDebugging("reattach", ["node", script], async (agent, ide) => {
			await ide.start("attach", { __debugThatExtension: 1 });
			await ide.stopAtStart();
			await agent.run("break", `${script}:5`);
			await agent.run("break-toggle", "BP#1");
			await ide.send("continue", { threadId: 1 });
			await ide.send("disconnect", {});
			await ide.closed;
			expect((await agent.json<{ state: string }>("status")).state).toBe("running");

			const back = await TestIde.connect(agent.session);
			try {
				await back.start("attach", { __debugThatExtension: 1 });
				// The agent's breakpoint is shown again, as it is now: switched off
				await back.until(() => back.received("debugThat/agentBreakpoint").length > 0);
				const [shown] = back.received<AgentBreakpointBody>("debugThat/agentBreakpoint");
				expect(shown?.breakpoint.line).toBe(5);
				expect(shown?.breakpoint.enabled).toBe(false);
				// Running: nothing to show until it stops
				expect(back.received("stopped")).toEqual([]);

				const stopped = back.next("stopped");
				await back.send("pause", { threadId: 1 });
				await stopped;
				expect((await agent.json<{ state: string }>("status")).state).toBe("paused");
				expect((await back.topFrame()).id).toBeGreaterThan(0);
			} finally {
				back.close();
			}
		});
	});
});
