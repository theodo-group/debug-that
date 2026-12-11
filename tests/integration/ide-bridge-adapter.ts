import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { resolve } from "node:path";
import {
	type Agent,
	type BreakLsItem,
	type BreakpointBody,
	type StoppedBody,
	type TestIde,
	withCoDebugging,
} from "../ide-harness.ts";

/** Each scenario runs several CLI commands, each a process to start: slow on a shared CI machine */
setDefaultTimeout(20_000);

type State = { status: string; location?: { url: string; line: number } };

export interface AdapterProgram {
	/** As in the test names */
	label: string;
	runtime: string;
	/** What the agent launches */
	command: string[];
	/** The source the IDE sets breakpoints in */
	source: string;
	/** A line where `variable` holds `value` */
	line: number;
	variable: { name: string; value: string };
	/** The line after it, where a step lands */
	nextLine: number;
	skip: boolean;
}

/**
 * The bridge over a session that is itself a DAP client (debugpy, lldb-dap, the Java adapter):
 * the IDE sees what the adapter reports, through the session, as the agent does.
 */
export function describeIdeBridgeOnAdapter(program: AdapterProgram): void {
	const source = resolve(program.source);
	const coDebug = (name: string, fn: (ide: TestIde, agent: Agent) => Promise<void>) =>
		withCoDebugging(`${program.label}-${name}`, program.command, (agent, ide) => fn(ide, agent), {
			runtime: program.runtime,
		});

	/** The IDE attached, its breakpoint hit */
	async function pauseAtLine(ide: TestIde): Promise<void> {
		await ide.start("attach", {}, { [source]: [{ line: program.line }] });
		const stopped = ide.next<StoppedBody>("stopped", (e) => e.reason === "breakpoint");
		await ide.send("continue", { threadId: 1 });
		await stopped;
	}

	describe.skipIf(program.skip)(`IDE bridge over ${program.label}`, () => {
		test("the IDE's breakpoint stops the program, and both sides see the same frame", () =>
			coDebug("break", async (ide, agent) => {
				await pauseAtLine(ide);
				const top = await ide.topFrame();
				expect(top.source?.path).toBe(source);
				expect(top.line).toBe(program.line);
				const state = await agent.json<State>("state");
				expect(state.status).toBe("paused");
				expect(state.location?.line).toBe(program.line);

				const locals = await ide.locals(top.id);
				expect(locals.get(program.variable.name)?.value).toBe(program.variable.value);
				const evaluated = await ide.send<{ result: string }>("evaluate", {
					expression: program.variable.name,
					frameId: top.id,
					context: "watch",
				});
				// As the adapter words it: Java's evaluator boxes an int (`Integer@80 "42"`)
				expect(evaluated.result).toContain(program.variable.value);
			}));

		test("steps go both ways", () =>
			coDebug("step", async (ide, agent) => {
				await pauseAtLine(ide);
				let stopped = ide.next<StoppedBody>("stopped");
				await ide.send("next", { threadId: 1 });
				await stopped;
				expect((await agent.json<State>("state")).location?.line).toBe(program.nextLine);

				stopped = ide.next<StoppedBody>("stopped");
				await agent.run("step", "over");
				await stopped;
				expect((await ide.topFrame()).line).toBeGreaterThan(program.nextLine);
			}));

		test("the agent's breakpoints reach the IDE, and the IDE's stay the agent's", () =>
			coDebug("breakpoints", async (ide, agent) => {
				await ide.start("attach", {}, { [source]: [{ line: program.line }] });
				const added = ide.next<BreakpointBody>("breakpoint", (e) => e.reason === "new");
				await agent.run("break", `${program.source}:${program.nextLine}`);
				expect((await added).breakpoint).toMatchObject({
					line: program.nextLine,
					source: { path: source },
				});
				const list = await agent.json<BreakLsItem[]>("break-ls");
				expect(list.map((bp) => bp.line).sort()).toEqual([program.line, program.nextLine].sort());
				// The agent can tell whose is whose
				expect(list.find((bp) => bp.line === program.line)?.owner).toBe("ide");
				expect(list.find((bp) => bp.line === program.nextLine)?.owner).toBeUndefined();
				expect(await agent.run("break-ls")).toContain("(set in the IDE)");

				await ide.send("disconnect", {});
				await ide.closed;
				const after = await agent.json<BreakLsItem[]>("break-ls");
				expect(after.map((bp) => bp.line)).toEqual([program.nextLine]);
				expect((await agent.json<{ state: string }>("status")).state).toBe("paused");
			}));
	});
}
