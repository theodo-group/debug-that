import { describe, expect, test } from "bun:test";
import { stepTo, withPausedSession } from "../../helpers.ts";

describe("Inspection commands", () => {
	test("getSource returns lines around pause location with current marker", () =>
		withPausedSession("test-source-basic", "tests/fixtures/js/step-app.js", async (session) => {
			const result = await session.getSource();
			expect(result.url).toBeDefined();
			expect(result.lines.length).toBeGreaterThan(0);
			expect(result.lines.filter((l) => l.current === true).length).toBe(1);
			expect(typeof result.lines.find((l) => l.current)?.column).toBe("number");
			for (const line of result.lines) {
				expect(typeof line.line).toBe("number");
				expect(typeof line.text).toBe("string");
			}
		}));

	test("getSource with file option shows source of specified file", () =>
		withPausedSession("test-source-file", "tests/fixtures/js/step-app.js", async (session) => {
			const result = await session.getSource({ file: "step-app.js" });
			expect(result.url).toContain("step-app.js");
			expect(result.lines.length).toBeGreaterThan(0);
		}));

	test("getSource at a position centers on it, in the file it names", () =>
		withPausedSession("test-source-at", "tests/fixtures/js/step-app.js", async (session) => {
			const result = await session.getSource({
				file: "step-app.js",
				at: { line: 11, column: 11 },
				lines: 1,
			});
			expect(result.lines.map((l) => l.line)).toEqual([10, 11, 12]);
			expect(result.lines[1]).toMatchObject({ current: true, column: 11 });
			expect(result.lines[1]?.text).toBe("const c = helper(a);");
		}));

	test("getSource at a position in a mapped source uses that source's lines", () =>
		withPausedSession("test-source-at-mapped", "tests/fixtures/ts/dist/app.js", async (session) => {
			const inSource = await session.getSource({ file: "app.ts", at: { line: 8 }, lines: 0 });
			expect(inSource.lines[0]?.text).toContain("const message: string");
			const inScript = await session.getSource({ file: "app.js", at: { line: 2 }, lines: 0 });
			expect(inScript.lines[0]?.text).toContain("const message = ");
		}));

	test("getSource with all option returns entire file", () =>
		withPausedSession("test-source-all", "tests/fixtures/js/step-app.js", async (session) => {
			const result = await session.getSource({ all: true });
			expect(result.lines.length).toBeGreaterThanOrEqual(10);
		}));

	test("getScripts lists loaded scripts including step-app.js", () =>
		withPausedSession("test-scripts-list", "tests/fixtures/js/step-app.js", async (session) => {
			const scripts = session.getScripts();
			expect(scripts.length).toBeGreaterThan(0);
			const stepApp = scripts.find((s) => s.url.includes("step-app.js"));
			expect(stepApp).toBeDefined();
			expect(stepApp?.scriptId).toBeDefined();
		}));

	test("getScripts with filter narrows results", () =>
		withPausedSession("test-scripts-filter", "tests/fixtures/js/step-app.js", async (session) => {
			const allScripts = session.getScripts();
			const filtered = session.getScripts("step-app");
			expect(filtered.length).toBeGreaterThan(0);
			expect(filtered.find((s) => s.url.includes("step-app.js"))).toBeDefined();
			expect(filtered.length).toBeLessThanOrEqual(allScripts.length);
		}));

	test("getStack returns stack frames with refs and correct format", () =>
		withPausedSession("test-stack-basic", "tests/fixtures/js/step-app.js", async (session) => {
			const stack = session.getStack();
			expect(stack.length).toBeGreaterThan(0);
			for (const frame of stack) {
				expect(frame.ref).toMatch(/^@f\d+$/);
				expect(typeof frame.functionName).toBe("string");
				expect(typeof frame.file).toBe("string");
				expect(typeof frame.line).toBe("number");
				expect(frame.line).toBeGreaterThan(0);
			}
		}));

	test("getStack while inside a function shows multiple frames", () =>
		withPausedSession("test-stack-nested", "tests/fixtures/js/step-app.js", async (session) => {
			let currentLine = session.getStatus().pauseInfo?.line ?? 0;
			while (currentLine < 10 && session.sessionState === "paused") {
				await stepTo(session, "over");
				currentLine = session.getStatus().pauseInfo?.line ?? currentLine;
			}
			await stepTo(session, "into");
			const line = session.getStatus().pauseInfo?.line;
			if (line !== undefined && line >= 10) {
				await stepTo(session, "into");
			}
			expect(session.sessionState).toBe("paused");
			const stack = session.getStack();
			expect(stack.length).toBeGreaterThanOrEqual(2);
			expect(stack[0]?.functionName).toBe("helper");
		}));

	test("searchInScripts finds a string in step-app.js", () =>
		withPausedSession("test-search-basic", "tests/fixtures/js/step-app.js", async (session) => {
			const results = await session.searchInScripts("helper");
			expect(results.length).toBeGreaterThan(0);
			const match = results.find((r) => r.url.includes("step-app.js"));
			expect(match).toBeDefined();
			expect(match?.line).toBeGreaterThan(0);
			expect(match?.content).toContain("helper");
			expect(match?.content.slice((match?.column ?? 1) - 1).startsWith("helper")).toBe(true);

			const narrow = await session.searchInScripts("helper", { width: 12 });
			expect(narrow[0]?.content.length).toBeLessThanOrEqual(14);
		}));

	test("searchInScripts with no matches returns empty array", () =>
		withPausedSession("test-search-empty", "tests/fixtures/js/step-app.js", async (session) => {
			const results = await session.searchInScripts("xyzzy_nonexistent_string_12345");
			expect(results.length).toBe(0);
		}));
});
