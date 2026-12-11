import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type AgentBreakpointBody, withCoDebugging } from "../../ide-harness.ts";

/**
 * An editor that opened its folder through a symlink names every file under
 * that folder; the program names them by their real path.
 */
describe("IDE bridge: a workspace opened through a symlink", () => {
	const real = resolve("tests/fixtures/js");
	let dir = "";
	let linked = "";

	beforeAll(() => {
		dir = mkdtempSync(join(realpathSync(tmpdir()), "dbg-link-"));
		linked = join(dir, "workspace");
		symlinkSync(real, linked);
	});
	afterAll(() => rmSync(dir, { recursive: true, force: true }));

	test("the agent's breakpoints and the frames are named as the editor names the files", () =>
		withCoDebugging("symlink", ["node", join(real, "co-debug.js")], async (agent, ide) => {
			const file = join(linked, "co-debug.js");
			await ide.start("attach", {
				__debugThatExtension: 1,
				__debugThatWorkspaceFolders: [linked],
			});
			await ide.stopAtStart();

			// A frame opens the file the editor already shows, not a second tab on its real path
			expect((await ide.topFrame()).source?.path).toBe(file);

			// The agent names the file by its real path; the gutter is the editor's
			const shown = ide.next<AgentBreakpointBody>("debugThat/agentBreakpoint");
			await agent.run("break", `${join(real, "co-debug.js")}:5`);
			expect((await shown).breakpoint.path).toBe(file);

			// And what the editor sets under its own name is the same file to the session
			const stopped = ide.next("stopped");
			await ide.send("setBreakpoints", { source: { path: file }, breakpoints: [{ line: 3 }] });
			await ide.send("continue", { threadId: 1 });
			await stopped;
			expect((await ide.topFrame()).line).toBe(3);
			expect((await ide.topFrame()).source?.path).toBe(file);
		}));
});
