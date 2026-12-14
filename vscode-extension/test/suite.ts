/**
 * Runs inside VS Code's extension host (see test/run.ts): the human's side
 * is VS Code itself, driven through its API; the agent's side is the dbg
 * CLI, run from the repository's sources.
 */
import * as assert from "node:assert/strict";
import { execFile } from "node:child_process";
import * as path from "node:path";
import * as vscode from "vscode";

const repo = process.env.DBG_REPO ?? "";
const fixture = path.join(repo, "tests/fixtures/js/co-debug.js");
const fixtureUri = vscode.Uri.file(fixture);
const TIMEOUT_MS = 15_000;
/** Demo mode: each step is announced, then given this long to watch (DBG_DEMO_PACE_MS) */
const PACE_MS = Number(process.env.DBG_DEMO_PACE_MS ?? 0);

/** Says what happens next, in demo mode, and leaves time to see the last step land */
async function step(text: string): Promise<void> {
	console.log(`    · ${text}`);
	if (!PACE_MS) return;
	void vscode.window.showInformationMessage(text);
	await new Promise((r) => setTimeout(r, PACE_MS));
}

function dbg(session: string, ...args: string[]): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile(
			"bun",
			["run", path.join(repo, "src/main.ts"), "--session", session, ...args],
			{ cwd: repo, timeout: TIMEOUT_MS },
			(err, stdout, stderr) => {
				if (err) reject(new Error(`dbg ${args.join(" ")}: ${stderr || stdout || err.message}`));
				else resolve(stdout);
			},
		);
	});
}

async function dbgJson<T>(session: string, ...args: string[]): Promise<T> {
	return JSON.parse(await dbg(session, "--json", ...args)) as T;
}

async function until(what: string, check: () => boolean | Promise<boolean>): Promise<void> {
	const deadline = Date.now() + TIMEOUT_MS;
	while (!(await check())) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting for: ${what}`);
		await new Promise((r) => setTimeout(r, 100));
	}
}

// ── What VS Code and the bridge say to each other ────────────────────

type Message = {
	type: string;
	event?: string;
	command?: string;
	arguments?: unknown;
	body?: Record<string, unknown>;
};
const seen: Message[] = [];

vscode.debug.registerDebugAdapterTrackerFactory("debug-that", {
	createDebugAdapterTracker: () => ({
		onDidSendMessage: (m: Message) => void seen.push(m),
		onWillReceiveMessage: (m: Message) => void seen.push(m),
	}),
});

/** Resolves on the next message matching, from now on */
function next(match: (m: Message) => boolean): Promise<Message> {
	const from = seen.length;
	return new Promise((resolve, reject) => {
		const deadline = Date.now() + TIMEOUT_MS;
		const look = () => {
			const found = seen.slice(from).find(match);
			if (found) return resolve(found);
			if (Date.now() > deadline) return reject(new Error("Timed out waiting for a DAP message"));
			setTimeout(look, 50);
		};
		look();
	});
}

const stopped = () => next((m) => m.event === "stopped");

function sourceBreakpointsAt(line: number): vscode.SourceBreakpoint[] {
	return vscode.debug.breakpoints.filter(
		(bp): bp is vscode.SourceBreakpoint =>
			bp instanceof vscode.SourceBreakpoint &&
			bp.location.uri.fsPath === fixture &&
			bp.location.range.start.line === line - 1,
	);
}

async function startDebugging(config: Record<string, unknown>): Promise<vscode.DebugSession> {
	const started = new Promise<vscode.DebugSession>((resolve) => {
		const sub = vscode.debug.onDidStartDebugSession((s) => {
			sub.dispose();
			resolve(s);
		});
	});
	const ok = await vscode.debug.startDebugging(vscode.workspace.workspaceFolders?.[0], {
		type: "debug-that",
		name: "test",
		...config,
	} as vscode.DebugConfiguration);
	assert.ok(ok, "startDebugging returned false");
	return started;
}

/** The next debug session to start, whoever starts it */
function nextDebugSession(): Promise<vscode.DebugSession> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			sub.dispose();
			reject(new Error("Timed out waiting for a debug session to start"));
		}, TIMEOUT_MS);
		const sub = vscode.debug.onDidStartDebugSession((s) => {
			clearTimeout(timer);
			sub.dispose();
			resolve(s);
		});
	});
}

async function stopDebugging(session: vscode.DebugSession): Promise<void> {
	const ended = new Promise<void>((resolve) => {
		const sub = vscode.debug.onDidTerminateDebugSession((s) => {
			if (s.id !== session.id) return;
			sub.dispose();
			resolve();
		});
	});
	await vscode.debug.stopDebugging(session);
	await ended;
}

// ── Scenarios ───────────────────────────────────────────────────────

type State = { status: string; location?: { url: string; line: number } };
type Bp = { ref: string; line: number; condition?: string; disabled?: boolean };

const scenarios: Array<[string, () => Promise<void>]> = [
	[
		"attach: both sides drive one session, and the agent's breakpoints are editor breakpoints",
		async () => {
			const agent = "vscode-attach";
			await dbg(agent, "stop").catch(() => {});
			await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(fixtureUri));
			if (PACE_MS) await vscode.commands.executeCommand("workbench.view.debug");
			await step("Agent: dbg launch --brk node co-debug.js");
			await dbg(agent, "launch", "--brk", "node", fixture);

			await step("Human: attach VS Code to the agent's session");
			const entry = stopped();
			const session = await startDebugging({ request: "attach", session: agent });
			assert.equal((await entry).body?.reason, "entry");

			// The agent's conditional breakpoint shows in the editor, condition and all
			if (PACE_MS) await vscode.commands.executeCommand("workbench.debug.action.toggleRepl");
			await step('Agent: dbg break co-debug.js:5 --condition "item.qty > 2"');
			await dbg(agent, "break", `${fixture}:5`, "--condition", "item.qty > 2");
			await until(
				"the agent's breakpoint in the editor",
				() => sourceBreakpointsAt(5).length === 1,
			);
			assert.equal(sourceBreakpointsAt(5)[0]?.condition, "item.qty > 2");
			// VS Code sends it back as one of its own: still one breakpoint in the session
			await until("VS Code to send the agent's breakpoint back", () =>
				seen.some(
					(m) =>
						m.command === "setBreakpoints" &&
						JSON.stringify(m.arguments).includes('"condition":"item.qty > 2"'),
				),
			);
			assert.equal((await dbgJson<Bp[]>(agent, "break-ls")).length, 1);

			// The human's breakpoint is the agent's to see
			await step("Human: add a breakpoint on line 13 in the editor");
			vscode.debug.addBreakpoints([
				new vscode.SourceBreakpoint(new vscode.Location(fixtureUri, new vscode.Position(12, 0))),
			]);
			await until("the human's breakpoint in break-ls", async () => {
				const lines = (await dbgJson<Bp[]>(agent, "break-ls")).map((b) => b.line).sort();
				return lines.join() === "13,5";
			});

			await step("Agent: dbg break-ls now lists both breakpoints (lines 5 and 13)");
			// Continue from VS Code: the condition holds on the first item (qty 3)
			await step("Human: Continue (F5) — stops on the agent's conditional breakpoint");
			let stop = stopped();
			await session.customRequest("continue", { threadId: 1 });
			assert.equal((await stop).body?.reason, "breakpoint");
			assert.equal((await dbgJson<State>(agent, "state")).location?.line, 5);

			// The agent steps: VS Code follows
			await step("Agent: dbg state agrees, line 5. Now: dbg step over");
			stop = stopped();
			await dbg(agent, "step", "over");
			assert.equal((await stop).body?.reason, "step");

			// The agent removes its breakpoint: it leaves the editor
			await step("Agent: dbg break-rm — its breakpoint leaves the gutter");
			const [bp] = (await dbgJson<Bp[]>(agent, "break-ls")).filter((b) => b.line === 5);
			await dbg(agent, "break-rm", bp?.ref ?? "");
			await until(
				"the agent's breakpoint to leave the editor",
				() => sourceBreakpointsAt(5).length === 0,
			);

			// The human stops: the agent's program lives on, without the human's breakpoint
			await step("Agent: dbg break co-debug.js:7");
			await dbg(agent, "break", `${fixture}:7`);
			await until("the agent's second breakpoint", () => sourceBreakpointsAt(7).length === 1);

			// The human removes one of the agent's in the gutter: it leaves the session
			await step("Agent: dbg break co-debug.js:11 — Human: removes it in the gutter");
			await dbg(agent, "break", `${fixture}:11`);
			await until("the agent's third breakpoint", () => sourceBreakpointsAt(11).length === 1);
			vscode.debug.removeBreakpoints(sourceBreakpointsAt(11));
			await until("the removed breakpoint to leave the session", async () => {
				const lines = (await dbgJson<Bp[]>(agent, "break-ls")).map((b) => b.line).sort();
				return lines.join() === "13,7";
			});

			// Disabled in the editor is disabled for the agent, not removed
			await step("Human: disable all breakpoints, then enable them again");
			await vscode.commands.executeCommand("workbench.debug.viewlet.action.disableAllBreakpoints");
			await until("both breakpoints disabled in break-ls", async () => {
				const list = await dbgJson<Bp[]>(agent, "break-ls");
				return list.length === 2 && list.every((b) => b.disabled);
			});
			await vscode.commands.executeCommand("workbench.debug.viewlet.action.enableAllBreakpoints");
			await until("both breakpoints enabled in break-ls", async () => {
				const list = await dbgJson<Bp[]>(agent, "break-ls");
				return list.length === 2 && list.every((b) => !b.disabled);
			});

			// The agent switching one off shows in the editor, and stays in the session
			await step("Agent: dbg break-toggle — shown disabled in the gutter");
			const [seven] = (await dbgJson<Bp[]>(agent, "break-ls")).filter((b) => b.line === 7);
			await dbg(agent, "break-toggle", seven?.ref ?? "");
			await until(
				"the agent's breakpoint shown disabled",
				() => sourceBreakpointsAt(7).length === 1 && sourceBreakpointsAt(7)[0]?.enabled === false,
			);
			assert.deepEqual(
				(await dbgJson<Bp[]>(agent, "break-ls")).map((b) => [b.line, b.disabled ?? false]).sort(),
				[
					[13, false],
					[7, true],
				],
			);
			await dbg(agent, "break-toggle", seven?.ref ?? "");
			await until(
				"the agent's breakpoint shown enabled",
				() => sourceBreakpointsAt(7)[0]?.enabled === true,
			);
			await step(
				"Human: disconnect — the agent's program stays paused, its breakpoints leave the editor",
			);
			await stopDebugging(session);
			const after = await dbgJson<{ state: string }>(agent, "status");
			assert.equal(after.state, "paused");
			await until("the human's breakpoint to leave the session", async () => {
				const lines = (await dbgJson<Bp[]>(agent, "break-ls")).map((b) => b.line);
				return lines.join() === "7";
			});
			assert.equal(sourceBreakpointsAt(7).length, 0, "the agent's breakpoints leave the editor");
			assert.equal(sourceBreakpointsAt(13).length, 1, "the human's stay in the editor");

			await step("Done: the agent's session lives on (dbg status: paused)");
			vscode.debug.removeBreakpoints(vscode.debug.breakpoints);
			await dbg(agent, "stop");
		},
	],
	[
		"launch: VS Code starts the daemon and the program; the agent joins",
		async () => {
			const agent = "vscode-launch";
			await dbg(agent, "stop").catch(() => {});
			const entry = stopped();
			const session = await startDebugging({
				request: "launch",
				session: agent,
				command: ["node", fixture],
			});
			assert.equal((await entry).body?.reason, "entry");
			assert.equal((await dbgJson<State>(agent, "state")).status, "paused");

			const stop = stopped();
			await dbg(agent, "break", `${fixture}:13`);
			await dbg(agent, "continue");
			await stop;
			const trace = (await session.customRequest("stackTrace", { threadId: 1 })) as {
				stackFrames: Array<{ line: number }>;
			};
			assert.equal(trace.stackFrames[0]?.line, 13);

			// Stopping a launch ends the program
			await stopDebugging(session);
			await until("the program to end", async () => {
				const s = await dbgJson<{ state: string }>(agent, "status").catch(() => ({
					state: "idle",
				}));
				return s.state === "idle";
			});
			vscode.debug.removeBreakpoints(vscode.debug.breakpoints);
			await dbg(agent, "stop").catch(() => {});
		},
	],
	[
		"the Debug with Agent command joins a session, and waits for its program",
		async () => {
			const agent = "vscode-command";
			await dbg(agent, "stop").catch(() => {});
			// Nothing runs in the session yet: the IDE waits for the agent
			const started = new Promise<vscode.DebugSession>((resolve) => {
				const sub = vscode.debug.onDidStartDebugSession((s) => {
					sub.dispose();
					resolve(s);
				});
			});
			const entry = stopped();
			const attaching = vscode.commands.executeCommand("debug-that.attach", agent);
			await next((m) => m.event === "output" && String(m.body?.output).includes("Waiting"));
			await dbg(agent, "launch", "--brk", "node", fixture);
			assert.equal((await entry).body?.reason, "entry");
			await attaching;
			const session = await started;
			assert.equal(session.configuration.session, agent);
			await stopDebugging(session);
			assert.equal((await dbgJson<{ state: string }>(agent, "status")).state, "paused");
			await dbg(agent, "stop");
		},
	],
	[
		"follow agent: the window joins by itself a session started in its folder, and stays out once left",
		async () => {
			const agent = "vscode-follow";
			const settings = vscode.workspace.getConfiguration("debug-that");
			await dbg(agent, "stop").catch(() => {});
			await settings.update("followAgent", true, vscode.ConfigurationTarget.Global);
			try {
				await step("Agent: dbg launch --brk node co-debug.js — nobody clicks anything");
				const started = nextDebugSession();
				await dbg(agent, "launch", "--brk", "node", fixture);
				const session = await started;
				assert.equal(session.configuration.session, agent);
				await until("the agent to see the editor", async () => {
					return (await dbgJson<{ ideConnected?: boolean }>(agent, "status")).ideConnected === true;
				});
				assert.match(await dbg(agent, "ide"), /sessions: vscode-follow {2}follows the agent/);

				// The human walks out: the window does not walk back in by itself
				await step("Human: disconnect — the window stays out of that session");
				await stopDebugging(session);
				await dbg(agent, "break", `${fixture}:5`);
				await dbg(agent, "continue");
				assert.equal(vscode.debug.activeDebugSession, undefined);
				assert.equal(
					(await dbgJson<{ ideConnected?: boolean }>(agent, "status")).ideConnected,
					false,
				);
			} finally {
				await settings.update("followAgent", false, vscode.ConfigurationTarget.Global);
				vscode.debug.removeBreakpoints(vscode.debug.breakpoints);
				await dbg(agent, "stop").catch(() => {});
			}
		},
	],
	[
		"dbg ide attach: the agent brings the window in, when it does not follow",
		async () => {
			const agent = "vscode-ide-attach";
			await dbg(agent, "stop").catch(() => {});
			await dbg(agent, "launch", "--brk", "node", fixture);
			assert.match(await dbg(agent, "ide"), /sessions: none {2}does not follow the agent/);

			await step("Agent: dbg ide attach");
			const started = nextDebugSession();
			const said = await dbg(agent, "ide", "attach");
			assert.match(said, /joined session "vscode-ide-attach"/);
			const session = await started;
			assert.equal(session.configuration.session, agent);
			assert.match(await dbg(agent, "ide", "attach"), /is already on session "vscode-ide-attach"/);

			await stopDebugging(session);
			vscode.debug.removeBreakpoints(vscode.debug.breakpoints);
			await dbg(agent, "stop");
		},
	],
];

export async function run(): Promise<void> {
	assert.ok(repo, "DBG_REPO must be set");
	vscode.debug.removeBreakpoints(vscode.debug.breakpoints);
	const failures: string[] = [];
	const only = process.env.DBG_SCENARIO;
	for (const [name, scenario] of scenarios) {
		if (only && !name.includes(only)) continue;
		try {
			await scenario();
			console.log(`  ✓ ${name}`);
		} catch (err) {
			console.log(`  ✗ ${name}\n    ${err instanceof Error ? err.stack : err}`);
			failures.push(name);
		}
	}
	if (failures.length > 0) throw new Error(`${failures.length} scenario(s) failed`);
}
