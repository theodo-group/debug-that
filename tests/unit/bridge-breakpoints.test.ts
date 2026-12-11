// biome-ignore-all lint/suspicious/noTemplateCurlyInString: logpoint templates are text here

import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import type { DebugProtocol } from "@vscode/debugprotocol";
import { BreakpointSync } from "../../src/bridge/breakpoints.ts";
import {
	AGENT_BREAKPOINT_EVENT,
	type AgentBreakpointEventBody,
} from "../../src/bridge/protocol.ts";
import { EditorPaths } from "../../src/bridge/translate.ts";
import { nullLogger } from "../../src/logger/index.ts";
import type { BreakpointListItem, Session } from "../../src/session/session.ts";

const FILE = resolve("tests/fixtures/js/co-debug.js");
const OTHER = resolve("tests/fixtures/js/step-app.js");

/** The breakpoint side of a session, kept in a list */
class FakeSession {
	items: BreakpointListItem[] = [];
	next = 1;
	features = { functionBreakpoints: true, breakpointToggle: true };

	listBreakpoints(): BreakpointListItem[] {
		return this.items.map((item) => ({ ...item }));
	}

	/** What the agent does through the CLI */
	agentBreak(url: string, line: number, extra: Partial<BreakpointListItem> = {}): string {
		const ref = `BP#${this.next++}`;
		this.items.push({ ref, type: "BP", url, line, ...extra });
		return ref;
	}

	/** As V8: one breakpoint per spot */
	private refuseTaken(file: string, line: number): void {
		if (this.items.some((i) => i.url === file && i.line === line && !i.disabled)) {
			throw new Error("Breakpoint at specified location already exists.");
		}
	}

	async setBreakpoint(
		file: string,
		line: number,
		options: { condition?: string; hitCount?: number; owner?: "ide" } = {},
	) {
		this.refuseTaken(file, line);
		const ref = this.agentBreak(file, line, {
			condition: options.condition,
			hitCount: options.hitCount,
			owner: options.owner,
		});
		return { ref, location: { url: file, line } };
	}

	async setLogpoint(file: string, line: number, template: string, options: { owner?: "ide" } = {}) {
		this.refuseTaken(file, line);
		const ref = `LP#${this.next++}`;
		this.items.push({ ref, type: "LP", url: file, line, template, owner: options.owner });
		return { ref, location: { url: file, line } };
	}

	async setFunctionBreakpoint(name: string, options: { owner?: "ide" } = {}) {
		const ref = `BP#${this.next++}`;
		this.items.push({
			ref,
			type: "BP",
			url: `fn:${name}`,
			line: 0,
			fn: name,
			owner: options.owner,
		});
		return { ref };
	}

	async removeBreakpoint(ref: string) {
		this.items = this.items.filter((item) => item.ref !== ref);
	}

	async toggleBreakpoint(ref: string) {
		const item = this.items.find((i) => i.ref === ref);
		if (!item) throw new Error(`Unknown ref ${ref}`);
		item.disabled = item.disabled ? undefined : true;
		return { ref, state: item.disabled ? "disabled" : "enabled" };
	}

	getScripts() {
		return [];
	}
}

type Sent = { event: string; body: unknown };

/** A bridge on its own fake session, recording what it sends: one per test, as tests run at once */
function setup(extension: boolean) {
	const session = new FakeSession();
	let sent: Sent[] = [];
	const bridge = new BreakpointSync(() => session as unknown as Session, {
		extension,
		paths: new EditorPaths(),
		send: (event, body) => sent.push({ event, body }),
		log: nullLogger().child("bridge"),
	});
	return {
		bridge,
		session,
		agentEvents: () =>
			sent
				.filter((s) => s.event === AGENT_BREAKPOINT_EVENT)
				.map((s) => s.body as AgentBreakpointEventBody),
		dapEvents: () =>
			sent
				.filter((s) => s.event === "breakpoint")
				.map((s) => s.body as DebugProtocol.BreakpointEvent["body"]),
		sent: () => sent,
		clearSent: () => {
			sent = [];
		},
		/** Lets a reconcile scheduled by changed() run */
		settle: async () => {
			await Bun.sleep(5);
			await bridge.goLive();
		},
	};
}

function request(path: string, breakpoints: DebugProtocol.SourceBreakpoint[]) {
	return { source: { path }, breakpoints };
}

describe("BreakpointSync: the IDE's requests", () => {
	test("set session breakpoints, answered with ids, lines and behaviors", async () => {
		const { bridge, session } = setup(true);
		const result = await bridge.setSourceBreakpoints(
			request(FILE, [
				{ line: 5, condition: "x > 1" },
				{ line: 7, logMessage: "sum is {sum}" },
			]),
		);
		expect(result.map((bp) => [bp.id, bp.line, bp.verified])).toEqual([
			[1, 5, true],
			[2, 7, true],
		]);
		expect(session.items).toMatchObject([
			{ line: 5, condition: "x > 1", type: "BP" },
			{ line: 7, template: "`sum is ${sum}`", type: "LP" },
		]);
	});

	test("asking again for the same breakpoints changes nothing", async () => {
		const { bridge, session } = setup(true);
		const first = await bridge.setSourceBreakpoints(
			request(FILE, [{ line: 5 }, { line: 7, logMessage: "{a}" }]),
		);
		const again = await bridge.setSourceBreakpoints(
			request(FILE, [{ line: 5 }, { line: 7, logMessage: "{a}" }]),
		);
		expect(again.map((bp) => bp.id)).toEqual(first.map((bp) => bp.id));
		expect(session.items).toHaveLength(2);
	});

	test("a breakpoint turned logpoint replaces it on the same spot", async () => {
		const { bridge, session } = setup(true);
		await bridge.setSourceBreakpoints(request(FILE, [{ line: 5 }]));
		const [lp] = await bridge.setSourceBreakpoints(request(FILE, [{ line: 5, logMessage: "{x}" }]));
		expect(lp?.verified).toBe(true);
		expect(session.items.map((i) => i.type)).toEqual(["LP"]);
	});

	test("a changed condition is a new breakpoint, and the old one goes", async () => {
		const { bridge, session } = setup(true);
		await bridge.setSourceBreakpoints(request(FILE, [{ line: 5, condition: "a" }]));
		await bridge.setSourceBreakpoints(request(FILE, [{ line: 5, condition: "b" }]));
		expect(session.items.map((i) => i.condition)).toEqual(["b"]);
	});

	test("one file's request leaves the other files alone", async () => {
		const { bridge, session } = setup(false);
		await bridge.setSourceBreakpoints(request(FILE, [{ line: 5 }]));
		await bridge.setSourceBreakpoints(request(OTHER, [{ line: 3 }]));
		await bridge.setSourceBreakpoints(request(OTHER, []));
		expect(session.items.map((i) => i.line)).toEqual([5]);
	});

	test("requests sent together apply one after the other", async () => {
		const { bridge, session } = setup(true);
		const [a, b, c] = await Promise.all([
			bridge.setSourceBreakpoints(request(FILE, [{ line: 5 }])),
			bridge.setSourceBreakpoints(request(FILE, [{ line: 5 }, { line: 7 }])),
			bridge.setSourceBreakpoints(request(OTHER, [{ line: 3 }])),
		]);
		expect(b?.[0]?.id).toBe(a?.[0]?.id);
		expect(c).toHaveLength(1);
		expect(session.items.map((i) => i.line)).toEqual([5, 7, 3]);
	});

	test("what the session cannot do comes back unverified, with why", async () => {
		const { bridge, session } = setup(true);
		const [bp] = await bridge.setSourceBreakpoints(
			request(FILE, [{ line: 5, hitCondition: "%2" }]),
		);
		expect(bp?.verified).toBe(false);
		expect(bp?.message).toContain("not supported");
		expect(session.items).toEqual([]);
	});

	test("a source without a file on disk cannot take breakpoints", async () => {
		const { bridge } = setup(true);
		const result = await bridge.setSourceBreakpoints({
			source: { name: "eval", sourceReference: 3 },
			breakpoints: [{ line: 1 }],
		});
		expect(result[0]?.verified).toBe(false);
	});
});

describe("BreakpointSync: the agent's breakpoints", () => {
	test("reach the extension in full once it is configured, and its echo is the same breakpoint", async () => {
		const { bridge, session, agentEvents, dapEvents } = setup(true);
		session.agentBreak(FILE, 5, { condition: "item.qty > 2", hitCount: 2 });
		session.items.push({ ref: "LP#9", type: "LP", url: FILE, line: 7, template: "`s=${sum}`" });
		bridge.changed();
		await Bun.sleep(5);
		expect(agentEvents()).toEqual([]); // Not configured yet

		await bridge.goLive();
		const announced = agentEvents();
		expect(announced.map((e) => e.reason)).toEqual(["new", "new"]);
		expect(announced[0]?.breakpoint).toMatchObject({
			path: FILE,
			line: 5,
			condition: "item.qty > 2",
			hitCondition: ">=2",
			enabled: true,
			verified: true,
		});
		expect(announced[1]?.breakpoint.logMessage).toBe("s={sum}");
		expect(dapEvents()).toEqual([]);

		const echo = await bridge.setSourceBreakpoints(
			request(FILE, [
				{ line: 5, condition: "item.qty > 2", hitCondition: ">=2" },
				{ line: 7, logMessage: "s={sum}" },
			]),
		);
		expect(echo.map((bp) => bp.id)).toEqual(announced.map((e) => e.breakpoint.id));
		expect(session.items).toHaveLength(2);
	});

	test("reach a plain DAP client as breakpoint events, function ones aside", async () => {
		const { bridge, session, dapEvents, settle } = setup(false);
		await bridge.goLive();
		session.agentBreak(FILE, 5);
		session.items.push({ ref: "BP#7", type: "BP", url: "fn:total", line: 0, fn: "total" });
		await settle();
		expect(dapEvents()).toEqual([
			{
				reason: "new",
				breakpoint: { id: 1, verified: true, line: 5, source: { name: "co-debug.js", path: FILE } },
			},
		]);
	});

	test("from the extension a list only adds: what it leaves out stays, whoever set it", async () => {
		const { bridge, session, settle } = setup(true);
		await bridge.goLive();
		await bridge.setSourceBreakpoints(request(FILE, [{ line: 11 }]));
		session.agentBreak(FILE, 13);
		await settle();
		// Sent before the IDE heard of line 13
		await bridge.setSourceBreakpoints(request(FILE, []));
		expect(session.items.map((i) => i.line)).toEqual([11, 13]);
		// Nor after it took it: a list is not how the extension removes
		await bridge.setSourceBreakpoints(request(FILE, [{ line: 11 }, { line: 13 }]));
		await bridge.setSourceBreakpoints(request(FILE, []));
		expect(session.items.map((i) => i.line)).toEqual([11, 13]);
	});

	test("the extension says what its user removed: the agent's as well as their own", async () => {
		const { bridge, session, agentEvents, settle } = setup(true);
		await bridge.goLive();
		await bridge.setSourceBreakpoints(request(FILE, [{ line: 11 }]));
		session.agentBreak(FILE, 13);
		await settle();
		const told = agentEvents().length;

		await bridge.editorChanged({ change: "removed", path: FILE, line: 13 });
		expect(session.items.map((i) => i.line)).toEqual([11]);
		await bridge.editorChanged({ change: "removed", path: FILE, line: 11 });
		expect(session.items).toEqual([]);
		// Gone already: nothing to do, and nothing to tell the editor that removed them
		await bridge.editorChanged({ change: "removed", path: FILE, line: 11 });
		await settle();
		expect(agentEvents().length).toBe(told);
	});

	test("removed where the editor shows it, when it bound on another line than asked", async () => {
		const { bridge, session } = setup(true);
		await bridge.setSourceBreakpoints(request(FILE, [{ line: 9 }]));
		// The engine moved it to the next line with code
		const [item] = session.items;
		if (item) item.line = 10;
		await bridge.editorChanged({ change: "removed", path: FILE, line: 9 });
		expect(session.items).toEqual([]);
	});

	test("disabled and enabled in the editor is disabled and enabled in the session", async () => {
		const { bridge, session, settle } = setup(true);
		await bridge.goLive();
		const ref = session.agentBreak(FILE, 13);
		await settle();

		await bridge.editorChanged({ change: "disabled", path: FILE, line: 13 });
		expect(session.items).toMatchObject([{ ref, disabled: true }]);
		// Said twice, or with the list VS Code sends alongside: the same
		await bridge.editorChanged({ change: "disabled", path: FILE, line: 13 });
		await bridge.setSourceBreakpoints(request(FILE, []));
		expect(session.items).toMatchObject([{ ref, disabled: true }]);

		await bridge.editorChanged({ change: "enabled", path: FILE, line: 13 });
		expect(session.items[0]?.disabled).toBeUndefined();
		await bridge.setSourceBreakpoints(request(FILE, [{ line: 13 }]));
		expect(session.items.map((i) => [i.ref, i.disabled])).toEqual([[ref, undefined]]);
	});

	test("a runtime that cannot switch a breakpoint off loses it, and gets it back enabled", async () => {
		const { bridge, session } = setup(true);
		session.features.breakpointToggle = false;
		await bridge.setSourceBreakpoints(request(FILE, [{ line: 13 }]));
		await bridge.editorChanged({ change: "disabled", path: FILE, line: 13 });
		expect(session.items).toEqual([]);
		await bridge.setSourceBreakpoints(request(FILE, [{ line: 13 }]));
		expect(session.items.map((i) => i.line)).toEqual([13]);
	});

	test("a plain client is not told of the agent's function breakpoints, so cannot drop them", async () => {
		const { bridge, session } = setup(false);
		await bridge.goLive();
		session.items.push({ ref: "BP#7", type: "BP", url: "fn:total", line: 0, fn: "total" });
		await bridge.setFunctionBreakpoints({ breakpoints: [] });
		expect(session.items.map((i) => i.fn)).toEqual(["total"]);
	});

	test("a plain client holds what it is told of: dropping it removes it", async () => {
		const { bridge, session, settle } = setup(false);
		await bridge.goLive();
		session.agentBreak(FILE, 13);
		await settle();
		await bridge.setSourceBreakpoints(request(FILE, []));
		expect(session.items).toEqual([]);
	});

	test("disabled stays disabled when the IDE leaves it out, and enabled when it asks for it", async () => {
		const { bridge, session, agentEvents, settle } = setup(true);
		await bridge.goLive();
		const ref = session.agentBreak(FILE, 13);
		await settle();
		await bridge.setSourceBreakpoints(request(FILE, [{ line: 13 }]));

		await session.toggleBreakpoint(ref);
		await settle();
		expect(agentEvents().at(-1)).toMatchObject({
			reason: "changed",
			breakpoint: { enabled: false },
		});
		await bridge.setSourceBreakpoints(request(FILE, []));
		expect(session.items[0]?.disabled).toBe(true);

		await bridge.setSourceBreakpoints(request(FILE, [{ line: 13 }]));
		expect(session.items[0]?.disabled).toBeUndefined();
	});

	test("removed by the agent: the IDE is told, by id", async () => {
		const { bridge, session, agentEvents, dapEvents, settle } = setup(true);
		await bridge.goLive();
		const ref = session.agentBreak(FILE, 13);
		await settle();
		const id = agentEvents()[0]?.breakpoint.id;
		await session.removeBreakpoint(ref);
		await settle();
		expect(agentEvents().at(-1)).toMatchObject({ reason: "removed", breakpoint: { id } });
		expect(dapEvents().at(-1)).toMatchObject({ reason: "removed", breakpoint: { id } });
	});

	test("bound later: the IDE is told it is verified now", async () => {
		const { bridge, session, agentEvents, dapEvents, settle } = setup(true);
		await bridge.goLive();
		const ref = session.agentBreak(FILE, 13, { pending: true });
		await settle();
		expect(agentEvents()[0]?.breakpoint).toMatchObject({ verified: false });
		const item = session.items.find((i) => i.ref === ref);
		if (item) item.pending = undefined;
		await settle();
		expect(dapEvents().at(-1)).toMatchObject({ reason: "changed", breakpoint: { verified: true } });
	});

	test("a short name resolves through the files the IDE named", async () => {
		const { bridge, session, agentEvents, settle } = setup(true);
		await bridge.goLive();
		await bridge.setSourceBreakpoints(request(FILE, [{ line: 11 }]));
		session.agentBreak("co-debug.js", 13);
		await settle();
		expect(agentEvents()[0]?.breakpoint.path).toBe(FILE);
	});
});

describe("BreakpointSync: the session's life", () => {
	test("when the IDE leaves, its breakpoints leave the session, the agent's stay", async () => {
		const { bridge, session, settle } = setup(true);
		await bridge.goLive();
		await bridge.setSourceBreakpoints(request(FILE, [{ line: 11 }]));
		await bridge.setFunctionBreakpoints({ breakpoints: [{ name: "total" }] });
		session.agentBreak(FILE, 13);
		await settle();
		await bridge.release();
		expect(session.items.map((i) => i.line)).toEqual([13]);
	});

	test("what the IDE sets is the IDE's in the session's own record", async () => {
		const { bridge, session, settle } = setup(true);
		await bridge.goLive();
		await bridge.setSourceBreakpoints(request(FILE, [{ line: 11 }, { line: 12, logMessage: "x" }]));
		await bridge.setFunctionBreakpoints({ breakpoints: [{ name: "total" }] });
		session.agentBreak(FILE, 13);
		await settle();
		// One the agent set and the editor then lists too stays the agent's
		await bridge.setSourceBreakpoints(
			request(FILE, [{ line: 11 }, { line: 12, logMessage: "x" }, { line: 13 }]),
		);
		expect(session.items.map((i) => [i.fn ?? i.line, i.owner])).toEqual([
			[11, "ide"],
			[12, "ide"],
			["total", "ide"],
			[13, undefined],
		]);
	});

	test("an IDE that leaves takes what an earlier IDE left behind too", async () => {
		const { bridge, session } = setup(true);
		// Set by a connection that never got to release it (a crash)
		session.agentBreak(FILE, 11, { owner: "ide" });
		session.agentBreak(FILE, 13);
		await bridge.goLive();
		await bridge.release();
		expect(session.items.map((i) => i.line)).toEqual([13]);
	});

	test("function breakpoints from the IDE are matched by name", async () => {
		const { bridge, session } = setup(true);
		const first = await bridge.setFunctionBreakpoints({ breakpoints: [{ name: "total" }] });
		const again = await bridge.setFunctionBreakpoints({
			breakpoints: [{ name: "total" }, { name: "render" }],
		});
		expect(again[0]?.id).toBe(first[0]?.id);
		await bridge.editorChanged({ change: "removed", functionName: "total" });
		await bridge.setFunctionBreakpoints({ breakpoints: [{ name: "render" }] });
		expect(session.items.map((i) => i.fn)).toEqual(["render"]);
	});
});
