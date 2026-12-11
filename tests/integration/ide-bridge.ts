import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { DebugProtocol } from "@vscode/debugprotocol";
import { getDapSocketPath } from "../../src/daemon/paths.ts";
import {
	Agent,
	type AgentBreakpointBody,
	type BreakLsItem,
	type BreakpointBody,
	type StoppedBody,
	TestIde,
	withCoDebugging,
} from "../ide-harness.ts";

/**
 * Each scenario runs several CLI commands, each a process to start: on a
 * shared CI machine that alone can take longer than a test is given.
 */
setDefaultTimeout(20_000);

const FIXTURE = "tests/fixtures/js/co-debug.js";
const FILE = resolve(FIXTURE);
const EXTENSION = { __debugThatExtension: 1 };
const AGENT_EVENT = "debugThat/agentBreakpoint";
const EDITOR_REQUEST = "debugThat/editorBreakpoint";

type State = { status: string; reason?: string; location?: { url: string; line: number } };
type Vars = Array<{ ref: string; name: string; value: string }>;

/**
 * The agent drives a session with `dbg`, a human drives the same one from an
 * IDE over the daemon's DAP bridge: each must see what the other does.
 */
export function describeIdeBridge(runtime: "node" | "bun"): void {
	const coDebug = (name: string, fn: (agent: Agent, ide: TestIde) => Promise<void>) =>
		withCoDebugging(`${runtime}-${name}`, [runtime, FIXTURE], fn);

	/** Paused in total(), on `sum += ...` (line 5), by an IDE breakpoint */
	async function pauseInLoop(ide: TestIde, args: Record<string, unknown> = {}): Promise<void> {
		await ide.start("attach", args, { [FILE]: [{ line: 5 }] });
		const stopped = ide.next<StoppedBody>("stopped");
		await ide.send("continue", { threadId: 1 });
		expect((await stopped).reason).toBe("breakpoint");
	}

	describe(`IDE bridge: attaching to the agent's session (${runtime})`, () => {
		test("the IDE sees the program paused where the agent left it", () =>
			coDebug("attach-pause", async (agent, ide) => {
				const status = await agent.json<{ dapSocket: string; ideConnected: boolean }>("status");
				expect(status.dapSocket).toBe(getDapSocketPath(agent.session));
				expect(status.ideConnected).toBe(true);

				await ide.start("attach");
				expect((await ide.stopAtStart()).reason).toBe("entry");
				const top = await ide.topFrame();
				expect(top.source?.path).toBe(FILE);
				const state = await agent.json<State>("state");
				expect(top.line).toBe(state.location?.line ?? -1);
			}));

		test("the IDE's breakpoints are the session's, and the program stops on them", () =>
			coDebug("ide-breakpoint", async (agent, ide) => {
				await pauseInLoop(ide);
				const list = await agent.json<BreakLsItem[]>("break-ls");
				expect(list.map((bp) => bp.line)).toEqual([5]);
				const state = await agent.json<State>("state");
				expect(state.status).toBe("paused");
				expect(state.location?.line).toBe(5);
			}));

		test("the IDE stepping moves the agent's state, and the agent stepping moves the IDE", () =>
			coDebug("stepping", async (agent, ide) => {
				await ide.start("attach", {}, { [FILE]: [{ line: 11 }] });
				let stopped = ide.next<StoppedBody>("stopped");
				await ide.send("continue", { threadId: 1 });
				await stopped;

				stopped = ide.next<StoppedBody>("stopped");
				await ide.send("stepIn", { threadId: 1 });
				expect((await stopped).reason).toBe("step");
				const state = await agent.json<State>("state");
				expect(state.location?.line).toBe(3); // let sum = 0, in total()
				expect((await ide.topFrame()).name).toBe("total");

				// A new stop is all the IDE needs (JSC reports no resume for a step)
				stopped = ide.next<StoppedBody>("stopped");
				await agent.run("step", "over");
				expect((await stopped).reason).toBe("step");
				expect((await ide.topFrame()).line).toBe(4);
			}));

		test("the IDE reads frames, scopes and values without touching the agent's refs", () =>
			coDebug("refs", async (agent, ide) => {
				await pauseInLoop(ide);
				const vars = await agent.json<Vars>("vars");
				const order = vars.find((v) => v.name === "order");
				expect(order).toBeDefined();

				// What VS Code does on every stop: frames, every scope, a hover, a watch
				const top = await ide.topFrame();
				const locals = await ide.locals(top.id);
				expect(locals.get("sum")?.value).toBe("0");
				const item = locals.get("item");
				expect(item?.variablesReference).toBeGreaterThan(0);
				const { variables } = await ide.send<{ variables: DebugProtocol.Variable[] }>("variables", {
					variablesReference: item?.variablesReference,
				});
				expect(variables.find((v) => v.name === "price")?.value).toBe("2");
				await ide.send("evaluate", { expression: "order.id", frameId: top.id, context: "hover" });

				// The agent's refs name what they named
				const props = await agent.json<Array<{ name: string; value: string }>>(
					"props",
					order?.ref ?? "",
				);
				expect(props.find((p) => p.name === "id")?.value).toBe("7");
				expect((await agent.json<Vars>("vars")).map((v) => v.ref)).toEqual(vars.map((v) => v.ref));
			}));

		test("the IDE evaluates, watches and sets values in the paused frame", () =>
			coDebug("evaluate", async (agent, ide) => {
				await pauseInLoop(ide);
				const top = await ide.topFrame();
				const result = await ide.send<{ result: string; variablesReference: number }>("evaluate", {
					expression: "item.price * 10",
					frameId: top.id,
					context: "repl",
				});
				expect(result.result).toBe("20");

				// Expanding an evaluated object, and the entries of a Map
				const tags = await ide.send<{ variablesReference: number }>("evaluate", {
					expression: "order.tags",
					frameId: top.id,
					context: "watch",
				});
				expect(tags.variablesReference).toBeGreaterThan(0);
				const { variables } = await ide.send<{ variables: DebugProtocol.Variable[] }>("variables", {
					variablesReference: tags.variablesReference,
				});
				expect(variables.length).toBeGreaterThan(0);

				// A hover must not change the program
				const hover = await ide.request("evaluate", {
					expression: "sum = 99",
					frameId: top.id,
					context: "hover",
				});
				expect(hover.success).toBe(false);
				// Hovering a word of a comment fails too, and that is no news to the user
				const word = await ide.request("evaluate", {
					expression: "the",
					frameId: top.id,
					context: "hover",
				});
				expect(word.success).toBe(false);
				expect(word.body?.error?.showUser).toBe(false);

				const { scopes } = await ide.send<{ scopes: DebugProtocol.Scope[] }>("scopes", {
					frameId: top.id,
				});
				const local = scopes.find((s) => s.presentationHint === "locals") ?? scopes[0];
				const set = await ide.send<{ value: string }>("setVariable", {
					variablesReference: local?.variablesReference,
					name: "sum",
					value: "41",
				});
				expect(set.value).toBe("41");
				expect((await agent.json<{ value: string }>("eval", "sum + 1")).value).toBe("42");
			}));

		test("the agent's commands show in the IDE's debug console", () =>
			coDebug("activity", async (agent, ide) => {
				await ide.start("attach");
				const echoed = ide.next<{ output: string; category: string }>("output", (e) =>
					e.output.includes("[dbg] eval"),
				);
				await agent.run("eval", "1 + 1");
				const output = await echoed;
				expect(output.category).toBe("console");
				expect(output.output).toContain("1 + 1");
			}));

		test("the program's output reaches the IDE", () =>
			coDebug("output", async (_agent, ide) => {
				await ide.start("attach");
				const printed = ide.next<{ output: string }>("output", (e) => e.output.includes("totals"));
				await ide.send("continue", { threadId: 1 });
				expect((await printed).output).toBe("totals 11 15\n");
			}));
	});

	describe(`IDE bridge: one set of breakpoints (${runtime})`, () => {
		test("an agent breakpoint reaches the extension in full, and its echo is the same breakpoint", () =>
			coDebug("agent-bp-extension", async (agent, ide) => {
				await ide.start("attach", EXTENSION);
				const added = ide.next<AgentBreakpointBody>(AGENT_EVENT);
				await agent.run("break", `${FIXTURE}:5`, "--condition", "item.qty > 2");
				const { reason, breakpoint } = await added;
				expect(reason).toBe("new");
				expect(breakpoint).toMatchObject({
					path: FILE,
					line: 5,
					condition: "item.qty > 2",
					verified: true,
				});

				// The extension adds it to the editor, and VS Code sends the file's breakpoints
				const echo = await ide.send<{ breakpoints: DebugProtocol.Breakpoint[] }>("setBreakpoints", {
					source: { path: FILE },
					breakpoints: [{ line: 5, condition: "item.qty > 2" }],
				});
				expect(echo.breakpoints[0]?.id).toBe(breakpoint.id);
				expect(await agent.json<BreakLsItem[]>("break-ls")).toHaveLength(1);
				// No standard event made VS Code add a second one
				expect(
					ide.received<BreakpointBody>("breakpoint").filter((e) => e.reason === "new"),
				).toEqual([]);
			}));

		test("an agent breakpoint reaches a plain DAP client as a breakpoint event", () =>
			coDebug("agent-bp-plain", async (agent, ide) => {
				await ide.start("attach");
				const added = ide.next<BreakpointBody>("breakpoint", (e) => e.reason === "new");
				await agent.run("break", `${FIXTURE}:7`);
				const { breakpoint } = await added;
				expect(breakpoint).toMatchObject({ line: 7, verified: true, source: { path: FILE } });
			}));

		test("breakpoints the agent set before the IDE came are announced when it is configured", () =>
			coDebug("agent-bp-before", async (agent, ide) => {
				await agent.run("break", `${FIXTURE}:13`);
				// biome-ignore lint/suspicious/noTemplateCurlyInString: the template the agent types
				await agent.run("logpoint", `${FIXTURE}:14`, "`second is ${second}`");
				await ide.start("attach", EXTENSION);
				await ide.until((events) => events.filter((e) => e.event === AGENT_EVENT).length >= 2);
				const announced = ide.received<AgentBreakpointBody>(AGENT_EVENT);
				const byLine = new Map(announced.map((e) => [e.breakpoint.line, e.breakpoint]));
				expect(byLine.get(13)).toMatchObject({ path: FILE, verified: true });
				expect(byLine.get(14)?.logMessage).toBe("second is {second}");
			}));

		test("the agent removing or toggling a breakpoint updates the IDE", () =>
			coDebug("agent-bp-remove", async (agent, ide) => {
				await ide.start("attach", EXTENSION);
				const added = ide.next<AgentBreakpointBody>(AGENT_EVENT);
				const bp = await agent.json<{ ref: string }>("break", `${FIXTURE}:13`);
				const { breakpoint } = await added;
				await ide.send("setBreakpoints", { source: { path: FILE }, breakpoints: [{ line: 13 }] });

				const disabled = ide.next<AgentBreakpointBody>(AGENT_EVENT);
				await agent.run("break-toggle", bp.ref);
				expect((await disabled).breakpoint).toMatchObject({ id: breakpoint.id, enabled: false });
				// VS Code leaves a disabled breakpoint out of the file's set: it stays, disabled
				await ide.send("setBreakpoints", { source: { path: FILE }, breakpoints: [] });
				expect((await agent.json<BreakLsItem[]>("break-ls"))[0]).toMatchObject({
					ref: bp.ref,
					disabled: true,
				});

				const removed = ide.next<BreakpointBody>("breakpoint", (e) => e.reason === "removed");
				await agent.run("break-rm", bp.ref);
				expect((await removed).breakpoint.id).toBe(breakpoint.id);
			}));

		test("the extension's lists only add; what its user removes or disables is said, the agent's too", () =>
			coDebug("ide-drops", async (agent, ide) => {
				await ide.start("attach", EXTENSION, { [FILE]: [{ line: 11 }] });
				const added = ide.next<AgentBreakpointBody>(AGENT_EVENT);
				const agents = await agent.json<{ ref: string }>("break", `${FIXTURE}:13`);
				await added;
				const lines = async () =>
					(await agent.json<BreakLsItem[]>("break-ls")).map((bp) => bp.line).sort();
				// Sent before the IDE heard of line 13: a list takes nothing away
				await ide.send("setBreakpoints", { source: { path: FILE }, breakpoints: [] });
				expect(await lines()).toEqual([11, 13]);

				// The human switches the agent's breakpoint off in the gutter, then on again
				await ide.send(EDITOR_REQUEST, { change: "disabled", path: FILE, line: 13 });
				const off = (await agent.json<BreakLsItem[]>("break-ls")).find((bp) => bp.line === 13);
				expect(off).toMatchObject({ ref: agents.ref, disabled: true });
				await ide.send(EDITOR_REQUEST, { change: "enabled", path: FILE, line: 13 });
				const on = (await agent.json<BreakLsItem[]>("break-ls")).find((bp) => bp.line === 13);
				expect(on?.disabled).toBeUndefined();

				// And removes it, and their own
				await ide.send(EDITOR_REQUEST, { change: "removed", path: FILE, line: 13 });
				expect(await lines()).toEqual([11]);
				await ide.send(EDITOR_REQUEST, { change: "removed", path: FILE, line: 11 });
				expect(await lines()).toEqual([]);
			}));

		test("conditions, hit counts and log messages from the IDE behave as the IDE means", () =>
			coDebug("ide-behaviors", async (agent, ide) => {
				await ide.start("attach", {}, {});
				const { breakpoints } = await ide.send<{ breakpoints: DebugProtocol.Breakpoint[] }>(
					"setBreakpoints",
					{
						source: { path: FILE },
						breakpoints: [
							{ line: 5, hitCondition: ">=3" },
							{ line: 7, condition: "sum > 12" },
							{ line: 14, logMessage: "first={first} second={second}" },
							{ line: 12, hitCondition: "%2" },
						],
					},
				);
				expect(breakpoints.map((bp) => bp.verified)).toEqual([true, true, true, false]);
				expect(breakpoints[3]?.message).toContain("not supported");

				let stopped = ide.next<StoppedBody>("stopped");
				await ide.send("continue", { threadId: 1 });
				await stopped;
				// The third time round the loop: the second call's first item
				const third = await ide.locals((await ide.topFrame()).id);
				expect(third.get("sum")?.value).toBe("0");
				expect((await agent.json<State>("state")).location?.line).toBe(5);

				// The log message fires on the way, before the program pauses again: a
				// logpoint as the program exits can lose its line on Bun, whose log needs
				// a round trip to the engine
				await ide.send("setBreakpoints", {
					source: { path: FILE },
					breakpoints: [
						{ line: 7, condition: "sum > 12" },
						// The loop's next item (the second call's second): sum is 6 by then
						{ line: 5, logMessage: "sum={sum}, price {item.price}" },
					],
				});
				const logged = ide.next<{ output: string }>("output", (e) => e.output.startsWith("sum="));
				stopped = ide.next<StoppedBody>("stopped");
				await ide.send("continue", { threadId: 1 });
				await stopped;
				expect((await logged).output).toBe("sum=6, price 5\n");
				const atReturn = await ide.locals((await ide.topFrame()).id);
				expect(atReturn.get("sum")?.value).toBe("15");
			}));

		test("a condition edited in the IDE takes over the breakpoint on that line", () =>
			coDebug("ide-edit-condition", async (agent, ide) => {
				await ide.start("attach", {}, { [FILE]: [{ line: 7, condition: "sum > 100" }] });
				const [edited] = (
					await ide.send<{ breakpoints: DebugProtocol.Breakpoint[] }>("setBreakpoints", {
						source: { path: FILE },
						breakpoints: [{ line: 7, condition: "sum > 12" }],
					})
				).breakpoints;
				expect(edited?.verified).toBe(true);
				const list = await agent.json<BreakLsItem[]>("break-ls");
				expect(list.map((bp) => bp.condition)).toEqual(["sum > 12"]);
				const stopped = ide.next<StoppedBody>("stopped");
				await ide.send("continue", { threadId: 1 });
				await stopped;
				expect((await ide.locals((await ide.topFrame()).id)).get("sum")?.value).toBe("15");
			}));

		test("function breakpoints from the IDE", () =>
			coDebug("ide-function-bp", async (agent, ide) => {
				await ide.start("attach");
				const { breakpoints } = await ide.send<{ breakpoints: DebugProtocol.Breakpoint[] }>(
					"setFunctionBreakpoints",
					{ breakpoints: [{ name: "total" }] },
				);
				expect(breakpoints[0]?.verified).toBe(true);
				const stopped = ide.next<StoppedBody>("stopped");
				await ide.send("continue", { threadId: 1 });
				await stopped;
				expect((await ide.topFrame()).name).toBe("total");
				const list = await agent.json<Array<{ url: string }>>("break-ls");
				expect(list.some((bp) => bp.url.includes("total"))).toBe(true);
			}));
	});

	describe(`IDE bridge: who ends what (${runtime})`, () => {
		test("an IDE that detaches leaves the program to the agent, and takes its breakpoints along", () =>
			coDebug("detach", async (agent, ide) => {
				await ide.start("attach", {}, { [FILE]: [{ line: 11 }] });
				await agent.run("break", `${FIXTURE}:13`);
				await ide.send("disconnect", {});
				await ide.closed;
				expect((await agent.json<BreakLsItem[]>("break-ls")).map((bp) => bp.line)).toEqual([13]);
				const status = await agent.json<{ state: string; ideConnected: boolean }>("status");
				expect(status.state).toBe("paused");
				await Bun.sleep(50);
				expect((await agent.json<{ ideConnected: boolean }>("status")).ideConnected).toBe(false);
			}));

		test("the agent stopping ends the IDE's session", () =>
			coDebug("agent-stops", async (agent, ide) => {
				await ide.start("attach");
				const terminated = ide.next("terminated");
				await agent.run("stop");
				await terminated;
				await ide.closed;
			}));

		test("the program ending ends the IDE's session", () =>
			coDebug("program-ends", async (_agent, ide) => {
				await ide.start("attach");
				const terminated = ide.next("terminated");
				await ide.send("continue", { threadId: 1 });
				await terminated;
			}));

		test("an IDE that connects takes over from the one before", () =>
			coDebug("takeover", async (agent, first) => {
				await first.start("attach", {}, { [FILE]: [{ line: 11 }] });
				const terminated = first.next("terminated");
				const second = await TestIde.connect(agent.session);
				try {
					await terminated;
					await second.start("attach", {}, { [FILE]: [{ line: 13 }] });
					expect((await second.stopAtStart()).reason).toBe("entry");
					// The first IDE's breakpoints left with it
					const lines = (await agent.json<BreakLsItem[]>("break-ls")).map((bp) => bp.line);
					expect(lines).toEqual([13]);
				} finally {
					second.close();
				}
			}));

		test("stopping an attached session never ends the agent's program", () =>
			coDebug("attach-terminate", async (agent, ide) => {
				await ide.start("attach");
				// What VS Code sends for Stop from the command palette on an attach
				await ide.send("disconnect", { terminateDebuggee: true });
				await ide.closed;
				expect((await agent.json<{ state: string }>("status")).state).toBe("paused");
			}));
	});

	describe(`IDE bridge: the program's life (${runtime})`, () => {
		test("an agent restart keeps the IDE's session and everyone's breakpoints", () =>
			coDebug("restart", async (agent, ide) => {
				await ide.start("attach", {}, { [FILE]: [{ line: 13 }] });
				const added = ide.next<BreakpointBody>("breakpoint", (e) => e.reason === "new");
				await agent.run("break", `${FILE}:11`);
				await added;
				const before = await agent.json<BreakLsItem[]>("break-ls");

				const entry = ide.next<StoppedBody>("stopped");
				await agent.run("restart");
				expect((await entry).reason).toBe("entry");
				expect(ide.received("terminated")).toEqual([]);
				// The same breakpoints under the same refs, and none the IDE was told is gone
				const after = await agent.json<BreakLsItem[]>("break-ls");
				expect(after.map((bp) => [bp.ref, bp.line])).toEqual(before.map((bp) => [bp.ref, bp.line]));
				expect(after.map((bp) => [bp.line, bp.owner]).sort()).toEqual([
					[11, undefined],
					[13, "ide"],
				]);
				const removed = ide
					.received<BreakpointBody>("breakpoint")
					.filter((e) => e.reason === "removed");
				expect(removed).toEqual([]);

				let stopped = ide.next<StoppedBody>("stopped");
				await ide.send("continue", { threadId: 1 });
				expect((await stopped).reason).toBe("breakpoint");
				expect((await ide.topFrame()).line).toBe(11);
				stopped = ide.next<StoppedBody>("stopped");
				await ide.send("continue", { threadId: 1 });
				expect((await stopped).reason).toBe("breakpoint");
				expect((await ide.topFrame()).line).toBe(13);
			}));

		test("the IDE's exception settings leave the agent's catch alone", () =>
			withCoDebugging(
				`${runtime}-exceptions`,
				[runtime, "tests/fixtures/js/exception-app.js"],
				async (_agent, ide) => {
					await ide.send("initialize", { adapterID: "debug-that" });
					// VS Code sends its unchecked boxes first: that must not undo the agent's choice
					await _agent.run("catch", "uncaught");
					const initialized = ide.next("initialized");
					await ide.send("attach", {});
					await initialized;
					await ide.send("setExceptionBreakpoints", { filters: [] });
					await ide.send("configurationDone");
					const stopped = ide.next<StoppedBody>("stopped", (e) => e.reason === "exception");
					await ide.send("continue", { threadId: 1 });
					await stopped;
					expect((await ide.topFrame()).line).toBe(5);
				},
			));

		test("breakpoints in TypeScript sources map to the running JavaScript", () =>
			withCoDebugging(
				`${runtime}-typescript`,
				// Node runs the compiled file and its map; Bun runs TypeScript itself
				[runtime, `tests/fixtures/ts/${runtime === "node" ? "dist/app.js" : "src/app.ts"}`],
				async (agent, ide) => {
					const source = resolve("tests/fixtures/ts/src/app.ts");
					await ide.start("attach", {}, { [source]: [{ line: 17 }] });
					const stopped = ide.next<StoppedBody>("stopped");
					await ide.send("continue", { threadId: 1 });
					expect((await stopped).reason).toBe("breakpoint");
					const top = await ide.topFrame();
					expect(top.source?.path).toBe(source);
					expect(top.line).toBe(17);
					expect((await agent.json<State>("state")).location?.url).toContain("app.ts");
				},
			));
	});

	describe(`IDE bridge: the IDE starts first (${runtime})`, () => {
		const fresh = async (name: string, fn: (agent: Agent, ide: TestIde) => Promise<void>) => {
			const agent = new Agent(`ide-${runtime}-${name}`);
			await agent.stop();
			await agent.startDaemon();
			const ide = await TestIde.connect(agent.session);
			try {
				await fn(agent, ide);
			} finally {
				ide.close();
				await agent.stop();
			}
		};

		test("an IDE launch the agent then joins", () =>
			fresh("launch", async (agent, ide) => {
				await ide.start("launch", { command: [runtime, FIXTURE] });
				expect((await ide.stopAtStart()).reason).toBe("entry");
				expect((await agent.json<State>("state")).status).toBe("paused");
				const added = ide.next<BreakpointBody>("breakpoint", (e) => e.reason === "new");
				await agent.run("break", `${FIXTURE}:13`);
				expect((await added).breakpoint.line).toBe(13);
			}));

		test("without stopOnEntry, the program runs to the IDE's first breakpoint", () =>
			fresh("launch-run", async (agent, ide) => {
				const stopped = ide.next<StoppedBody>("stopped");
				await ide.start(
					"launch",
					{ command: [runtime, FIXTURE], stopOnEntry: false },
					{ [FILE]: [{ line: 13 }] },
				);
				expect((await stopped).reason).toBe("breakpoint");
				expect((await agent.json<State>("state")).location?.line).toBe(13);
			}));

		test("a restart of what the IDE launched without stopOnEntry runs to its breakpoints", () =>
			fresh("launch-restart", async (agent, ide) => {
				let stopped = ide.next<StoppedBody>("stopped");
				await ide.start(
					"launch",
					{ command: [runtime, FIXTURE], stopOnEntry: false },
					{ [FILE]: [{ line: 13 }] },
				);
				await stopped;
				stopped = ide.next<StoppedBody>("stopped");
				await ide.send("restart", {});
				expect((await stopped).reason).toBe("breakpoint");
				expect((await agent.json<State>("state")).location?.line).toBe(13);
			}));

		test("an IDE that attaches while the agent's launch is under way gets the program", () =>
			fresh("attach-starting", async (agent, ide) => {
				const launching = agent.run("launch", "--brk", runtime, FIXTURE);
				await ide.start("attach");
				expect((await ide.stopAtStart()).reason).toBe("entry");
				await launching;
			}));

		test("an IDE that attaches before the agent launches waits for the program", () =>
			fresh("wait", async (agent, ide) => {
				const started = ide.start("attach");
				const waiting = ide.next<{ output: string }>("output", (e) => e.output.includes("Waiting"));
				await waiting;
				await agent.run("launch", "--brk", runtime, FIXTURE);
				await started;
				expect((await ide.stopAtStart()).reason).toBe("entry");
			}));

		test("an IDE cannot launch over the agent's running program", () =>
			fresh("busy", async (agent, ide) => {
				await agent.run("launch", "--brk", runtime, FIXTURE);
				await ide.send("initialize", { adapterID: "debug-that" });
				const response = await ide.request("launch", { command: [runtime, FIXTURE] });
				expect(response.success).toBe(false);
				expect(response.message).toContain("attach");
			}));

		test("an idle daemon goes away with its IDE socket", async () => {
			const agent = new Agent(`ide-${runtime}-idle-exit`);
			await agent.stop();
			await agent.startDaemon({ timeoutSec: 1 });
			const socket = getDapSocketPath(agent.session);
			const deadline = Date.now() + 10_000;
			while (existsSync(socket) && Date.now() < deadline) await Bun.sleep(100);
			expect(existsSync(socket)).toBe(false);
		});

		test("the daemon stays up while an IDE is connected, idle as it may be", () =>
			fresh("keepalive", async (agent, ide) => {
				await agent.stop();
				ide.close();
				await agent.startDaemon({ timeoutSec: 1 });
				const kept = await TestIde.connect(agent.session);
				try {
					await Bun.sleep(1_600);
					expect((await agent.json<{ ideConnected: boolean }>("status")).ideConnected).toBe(true);
				} finally {
					kept.close();
				}
			}));
	});
}
