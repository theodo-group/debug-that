import { describe, expect, test } from "bun:test";
import { commandDefs } from "../../src/cli/command.ts";
import { generateCommandHelp, generateHelp } from "../../src/cli/help.ts";
import "../../src/commands/index.ts";

const ANSI = "\x1b[";

describe("dbg --help", () => {
	const help = generateHelp();

	test("lists every command", () => {
		for (const name of commandDefs.keys()) {
			expect(help).toMatch(new RegExp(`^  ${name}( |$)`, "m"));
		}
	});

	test("opens with how to debug, before the list of commands", () => {
		const loop = help.indexOf("Debug loop:");
		expect(loop).toBeGreaterThan(-1);
		expect(help.indexOf("Refs:")).toBeGreaterThan(loop);
		expect(help.indexOf("Examples:")).toBeGreaterThan(loop);
		expect(help.indexOf("\nSession:")).toBeGreaterThan(help.indexOf("Examples:"));
	});

	test("stays short enough to read in one call", () => {
		expect(help.split("\n").length).toBeLessThan(160);
	});

	test("is plain unless colors are on, and says the same either way", () => {
		expect(help).not.toContain(ANSI);
		const colored = generateHelp({ color: true });
		expect(colored).toContain(ANSI);
		// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escapes are what is removed
		expect(colored.replace(/\x1b\[[0-9;]*m/g, "")).toBe(help);
	});
});

describe("dbg <command> --help", () => {
	test("shows usage, flags and the command's notes", () => {
		const help = generateCommandHelp("eval") ?? "";
		expect(help).toContain("Usage: dbg eval <expression>");
		expect(help).toContain("--frame");
		expect(help).toContain("Works while the program runs too");
	});

	test("an unknown command has none", () => {
		expect(generateCommandHelp("nope")).toBeNull();
	});
});
