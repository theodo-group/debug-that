import { vsCodeFamily } from "./vscode-family.ts";

/**
 * An editor dbg can put its extension into, so that a human follows the
 * agent's session there. One implementation per kind of editor; the
 * commands know only this.
 */
export interface IdeTarget {
	/** What the user types: `dbg install vscode` */
	readonly name: string;
	/** What dbg prints: "VS Code" */
	readonly label: string;
	/** Whether the editor is on this machine */
	isPresent(): boolean;
	/** Whether the editor has the extension */
	hasExtension(): Promise<boolean>;
	/** Adds the extension, or brings it up to date. Throws with the editor's own words when it fails. */
	installExtension(): Promise<void>;
	/** Removes the extension. Throws with the editor's own words when it fails. */
	uninstallExtension(): Promise<void>;
}

/** Every editor dbg knows, in the order they are listed */
export function ideTargets(): IdeTarget[] {
	return vsCodeFamily();
}

export function ideTarget(name: string): IdeTarget | undefined {
	return ideTargets().find((target) => target.name === name);
}
