import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installInEditors, uninstallFromEditors } from "../../src/ide/setup.ts";
import type { IdeTarget } from "../../src/ide/target.ts";
import { EXTENSION_ID, FORMER_EXTENSION_IDS, vsCodeFamily } from "../../src/ide/vscode-family.ts";

/** An editor's command line that records what it is asked and answers as told */
function fakeCli(answers: Record<string, { exitCode: number; output: string }> = {}) {
	const calls: string[][] = [];
	const run = async (argv: string[]) => {
		calls.push(argv);
		return answers[argv[1] ?? ""] ?? { exitCode: 0, output: "" };
	};
	return { calls, run };
}

function editor(name: string, lookup: Parameters<typeof vsCodeFamily>[0]): IdeTarget {
	const target = vsCodeFamily(lookup).find((t) => t.name === name);
	if (!target) throw new Error(`no editor ${name}`);
	return target;
}

describe("VS Code family", () => {
	test("an editor is present when its command is on the PATH", () => {
		const which = (command: string) => (command === "cursor" ? "/usr/local/bin/cursor" : null);
		const present = vsCodeFamily({ which, appDirs: [] }).filter((t) => t.isPresent());
		expect(present.map((t) => t.name)).toEqual(["cursor"]);
	});

	test("on macOS an editor is found in its application, without its command on the PATH", async () => {
		const apps = mkdtempSync(join(tmpdir(), "dbg-apps-"));
		const bin = join(apps, "Visual Studio Code.app/Contents/Resources/app/bin");
		mkdirSync(bin, { recursive: true });
		writeFileSync(join(bin, "code"), "");
		const cli = fakeCli();

		const vscode = editor("vscode", { which: () => null, appDirs: [apps], run: cli.run });
		expect(vscode.isPresent()).toBe(true);
		await vscode.installExtension();
		expect(cli.calls[0]).toEqual([
			join(bin, "code"),
			"--install-extension",
			EXTENSION_ID,
			"--force",
		]);
	});

	test("knows whether the editor has the extension", async () => {
		const which = () => "/bin/code";
		const withIt = fakeCli({
			"--list-extensions": { exitCode: 0, output: `ms-python.python\n${EXTENSION_ID}\n` },
		});
		const without = fakeCli({ "--list-extensions": { exitCode: 0, output: "ms-python.python\n" } });
		expect(await editor("vscode", { which, run: withIt.run }).hasExtension()).toBe(true);
		expect(await editor("vscode", { which, run: without.run }).hasExtension()).toBe(false);
	});

	test("installing removes the extension under its former name", async () => {
		const [former] = FORMER_EXTENSION_IDS;
		const cli = fakeCli({ "--list-extensions": { exitCode: 0, output: `${former}\n` } });
		const vscode = editor("vscode", { which: () => "/bin/code", run: cli.run });

		expect(await vscode.hasExtension()).toBe(true);
		cli.calls.length = 0;
		await vscode.installExtension();

		expect(cli.calls.map((argv) => argv.slice(1))).toEqual([
			["--install-extension", EXTENSION_ID, "--force"],
			["--list-extensions"],
			["--uninstall-extension", former],
		]);
	});

	test("uninstalling removes the extension under every name the editor has", async () => {
		const [former] = FORMER_EXTENSION_IDS;
		const cli = fakeCli({
			"--list-extensions": { exitCode: 0, output: `${former}\n${EXTENSION_ID}\n` },
		});
		const vscode = editor("vscode", { which: () => "/bin/code", run: cli.run });

		await vscode.uninstallExtension();

		expect(cli.calls.filter((argv) => argv[1] === "--uninstall-extension")).toEqual([
			["/bin/code", "--uninstall-extension", EXTENSION_ID],
			["/bin/code", "--uninstall-extension", former],
		]);
	});

	test("a failure carries the editor's own last words", async () => {
		const cli = fakeCli({
			"--install-extension": { exitCode: 1, output: "Installing...\nExtension not found.\n" },
		});
		const vscode = editor("vscode", { which: () => "/bin/code", run: cli.run });
		expect(vscode.installExtension()).rejects.toThrow("Extension not found.");
	});
});

/** A target that only records what was done to it */
function fakeTarget(label: string, options: { has?: boolean; fails?: string } = {}) {
	const done: string[] = [];
	const act = (what: string) => async () => {
		if (options.fails) throw new Error(options.fails);
		done.push(what);
	};
	const target: IdeTarget = {
		name: label.toLowerCase(),
		label,
		isPresent: () => true,
		hasExtension: async () => options.has ?? true,
		installExtension: act("install"),
		uninstallExtension: act("uninstall"),
	};
	return { target, done };
}

describe("installing into editors", () => {
	test("reports each editor, and that one failed", async () => {
		const good = fakeTarget("VS Code");
		const bad = fakeTarget("Cursor", { fails: "Extension not found." });
		const lines: string[] = [];

		const allDone = await installInEditors([good.target, bad.target], (line) => lines.push(line));

		expect(allDone).toBe(false);
		expect(good.done).toEqual(["install"]);
		expect(lines).toEqual([
			"VS Code: extension installed",
			"Cursor: extension not installed (Extension not found.)",
		]);
	});

	test("uninstalling leaves alone an editor that has no extension", async () => {
		const has = fakeTarget("VS Code");
		const hasNot = fakeTarget("Cursor", { has: false });
		const lines: string[] = [];

		const allDone = await uninstallFromEditors([has.target, hasNot.target], (l) => lines.push(l));

		expect(allDone).toBe(true);
		expect(has.done).toEqual(["uninstall"]);
		expect(hasNot.done).toEqual([]);
		expect(lines).toEqual(["VS Code: extension removed", "Cursor: no extension to remove"]);
	});
});
