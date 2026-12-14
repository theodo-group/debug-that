import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { IdeTarget } from "./target.ts";

/** The extension, as the Visual Studio Marketplace and Open VSX name it */
export const EXTENSION_ID = "theodo.debug-that-ide";

/**
 * The names the extension was published under before. An editor that still
 * has one of them would run two debug-that extensions next to each other, so
 * installing removes them, and uninstalling counts them as the extension.
 */
export const FORMER_EXTENSION_IDS = ["thomas-walter-theodo.debug-that"];

/**
 * VS Code and the editors built from it. They take the same extension the
 * same way, through a command line of their own, and differ by its name.
 */
export function vsCodeFamily(lookup: EditorLookup = {}): IdeTarget[] {
	return EDITORS.map((editor) => new VsCodeFamilyEditor(editor, lookup));
}

interface Editor {
	name: string;
	label: string;
	/** The editor's command line, as found on the PATH */
	cli: string;
	/** Its application on macOS, which holds the command line whether or not the PATH does */
	macApp: string;
}

const EDITORS: Editor[] = [
	{ name: "vscode", label: "VS Code", cli: "code", macApp: "Visual Studio Code.app" },
	{ name: "cursor", label: "Cursor", cli: "cursor", macApp: "Cursor.app" },
	{ name: "windsurf", label: "Windsurf", cli: "windsurf", macApp: "Windsurf.app" },
	{ name: "vscodium", label: "VSCodium", cli: "codium", macApp: "VSCodium.app" },
	{
		name: "vscode-insiders",
		label: "VS Code Insiders",
		cli: "code-insiders",
		macApp: "Visual Studio Code - Insiders.app",
	},
];

/** Where to look for editors and how to run them: the machine's own, unless a test says otherwise */
export interface EditorLookup {
	/** The path of a command, or null: `Bun.which` by default */
	which?: (command: string) => string | null;
	/** The folders that hold applications (macOS) */
	appDirs?: string[];
	/** Runs a command line to its end */
	run?: (argv: string[]) => Promise<{ exitCode: number; output: string }>;
}

class VsCodeFamilyEditor implements IdeTarget {
	readonly name: string;
	readonly label: string;

	constructor(
		private readonly editor: Editor,
		private readonly lookup: EditorLookup,
	) {
		this.name = editor.name;
		this.label = editor.label;
	}

	isPresent(): boolean {
		return this.cliPath() !== null;
	}

	async hasExtension(): Promise<boolean> {
		return (await this.installedIds()).length > 0;
	}

	async installExtension(): Promise<void> {
		// --force: an older version is brought up to date instead of kept
		this.check(await this.cli("--install-extension", EXTENSION_ID, "--force"));
		// After, not before: if the install fails the editor keeps the one it had
		for (const former of await this.installedIds(FORMER_EXTENSION_IDS)) {
			this.check(await this.cli("--uninstall-extension", former));
		}
	}

	async uninstallExtension(): Promise<void> {
		for (const id of await this.installedIds()) {
			this.check(await this.cli("--uninstall-extension", id));
		}
	}

	/** Which of these names of the extension the editor has: by default any it ever had */
	private async installedIds(
		among: string[] = [EXTENSION_ID, ...FORMER_EXTENSION_IDS],
	): Promise<string[]> {
		const { exitCode, output } = await this.cli("--list-extensions");
		if (exitCode !== 0) return [];
		const installed = new Set(output.split("\n").map((line) => line.trim()));
		return among.filter((id) => installed.has(id));
	}

	private check(result: { exitCode: number; output: string }): void {
		if (result.exitCode === 0) return;
		const lastLine = result.output.trim().split("\n").at(-1) ?? "";
		throw new Error(lastLine || `${this.editor.cli} exited with code ${result.exitCode}`);
	}

	private cli(...args: string[]): Promise<{ exitCode: number; output: string }> {
		const path = this.cliPath();
		if (path === null) throw new Error(`${this.label} is not on this machine`);
		return (this.lookup.run ?? run)([path, ...args]);
	}

	/** The PATH first; on macOS an editor is often installed without its command on it */
	private cliPath(): string | null {
		const onPath = (this.lookup.which ?? Bun.which)(this.editor.cli);
		if (onPath) return onPath;
		for (const dir of this.lookup.appDirs ?? defaultAppDirs()) {
			const inApp = join(dir, this.editor.macApp, "Contents/Resources/app/bin", this.editor.cli);
			if (existsSync(inApp)) return inApp;
		}
		return null;
	}
}

function defaultAppDirs(): string[] {
	if (process.platform !== "darwin") return [];
	return ["/Applications", join(homedir(), "Applications")];
}

async function run(argv: string[]): Promise<{ exitCode: number; output: string }> {
	const proc = Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	return { exitCode, output: stdout + stderr };
}
