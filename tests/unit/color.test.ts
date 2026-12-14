import { describe, expect, test } from "bun:test";
import { shouldEnableColor } from "../../src/formatter/color.ts";
import { runningUnderAgent } from "../../src/util/agent-env.ts";

describe("runningUnderAgent", () => {
	test("a plain shell is not an agent", () => {
		expect(runningUnderAgent({ TERM: "xterm-256color", HOME: "/home/me" })).toBe(false);
	});

	test("the variable harnesses share", () => {
		expect(runningUnderAgent({ AI_AGENT: "claude-code_2-1-345_agent" })).toBe(true);
	});

	test.each([
		"CLAUDECODE",
		"CURSOR_AGENT",
		"CODEX_SANDBOX",
		"COPILOT_CLI",
		"OPENCODE",
		"GEMINI_CLI",
	])("%s alone is enough", (name) => {
		expect(runningUnderAgent({ [name]: "1" })).toBe(true);
	});

	test("a variable switched off does not count", () => {
		expect(runningUnderAgent({ CLAUDECODE: "" })).toBe(false);
		expect(runningUnderAgent({ CLAUDECODE: "0" })).toBe(false);
	});
});

describe("shouldEnableColor", () => {
	const terminal = { env: {}, isTTY: true };
	const pipe = { env: {}, isTTY: false };

	test("on in a terminal, off through a pipe", () => {
		expect(shouldEnableColor(undefined, terminal)).toBe(true);
		expect(shouldEnableColor(undefined, pipe)).toBe(false);
	});

	test("the flag decides, either way", () => {
		expect(shouldEnableColor(true, pipe)).toBe(true);
		expect(shouldEnableColor(false, terminal)).toBe(false);
		expect(shouldEnableColor(true, { env: { NO_COLOR: "1" }, isTTY: false, json: true })).toBe(
			true,
		);
	});

	test("off for an agent, even one that hands the command a terminal", () => {
		expect(shouldEnableColor(undefined, { env: { CLAUDECODE: "1" }, isTTY: true })).toBe(false);
	});

	test("off for JSON output", () => {
		expect(shouldEnableColor(undefined, { ...terminal, json: true })).toBe(false);
	});

	test("NO_COLOR and a dumb terminal switch it off", () => {
		expect(shouldEnableColor(undefined, { env: { NO_COLOR: "1" }, isTTY: true })).toBe(false);
		expect(shouldEnableColor(undefined, { env: { NO_COLOR: "" }, isTTY: true })).toBe(true);
		expect(shouldEnableColor(undefined, { env: { TERM: "dumb" }, isTTY: true })).toBe(false);
	});

	test("FORCE_COLOR and DBG_COLOR switch it on where it would be off", () => {
		expect(shouldEnableColor(undefined, { env: { FORCE_COLOR: "1" }, isTTY: false })).toBe(true);
		expect(shouldEnableColor(undefined, { env: { DBG_COLOR: "1", CLAUDECODE: "1" } })).toBe(true);
		expect(shouldEnableColor(undefined, { env: { DBG_COLOR: "0" }, isTTY: true })).toBe(false);
		expect(shouldEnableColor(undefined, { env: { NO_COLOR: "1", FORCE_COLOR: "1" } })).toBe(false);
	});
});
