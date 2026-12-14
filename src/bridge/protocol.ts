/**
 * What the bridge and the debug-that editor extension agree on beyond DAP.
 * The one definition for both: the extension bundles this file, so it
 * imports nothing.
 */

/**
 * A launch or attach argument the extension adds, with the version of this
 * protocol it speaks: the client takes AGENT_BREAKPOINT_EVENT. A client
 * without it is a plain DAP client, told of breakpoints in DAP's own words.
 */
export const EXTENSION_ARGUMENT = "__debugThatExtension";
export const EXTENSION_PROTOCOL = 1;

/**
 * The launch or attach argument with the folders the editor has open, as it
 * names them. A folder reached through a symlink is another name for files
 * the program knows by their real path; the bridge answers in the editor's.
 */
export const WORKSPACE_FOLDERS_ARGUMENT = "__debugThatWorkspaceFolders";

/**
 * The event that hands the extension a breakpoint someone else set, removed
 * or toggled in the session (the agent), in full: the extension adds it to
 * the editor with its condition and log message, which DAP's own
 * `breakpoint` event cannot carry.
 */
export const AGENT_BREAKPOINT_EVENT = "debugThat/agentBreakpoint";

export interface AgentBreakpointEventBody {
	reason: "new" | "changed" | "removed";
	breakpoint: ShownBreakpoint;
}

/**
 * The request by which the extension says what its user did to a breakpoint
 * in the editor: removed it, disabled it, enabled it. DAP has no words for
 * these: it sends a file's whole list, without identities, from which a
 * removal can only be guessed, and a list sent a moment before the agent set
 * a breakpoint would guess it away. So from the extension a list only ever
 * adds, and what goes or is switched off is said here, by where it is.
 */
export const EDITOR_BREAKPOINT_REQUEST = "debugThat/editorBreakpoint";

export interface EditorBreakpointArguments {
	change: "removed" | "disabled" | "enabled";
	/** A source breakpoint's file and line, counted from 1; a function breakpoint has a name instead */
	path?: string;
	line?: number;
	column?: number;
	functionName?: string;
}

/** A breakpoint as an editor shows it */
export interface ShownBreakpoint {
	id: number;
	/** Where a source breakpoint is; a function breakpoint has a name instead */
	path?: string;
	functionName?: string;
	line?: number;
	column?: number;
	condition?: string;
	hitCondition?: string;
	logMessage?: string;
	enabled: boolean;
	verified: boolean;
	message?: string;
}

// ── Between the CLI and an editor window (`dbg ide`) ─────────────────
// A window listens on a socket of its own in getIdeSocketDir(); a request
// and its response are each one line of JSON.

/** What a window says of itself */
export interface IdeWindowInfo {
	/** The editor, as it names itself: "Visual Studio Code", "Cursor" */
	editor: string;
	/** The folders it has open, symlinks resolved */
	folders: string[];
	/** The agent sessions it debugs */
	sessions: string[];
	/** Whether it joins by itself the sessions started in its folders */
	follow: boolean;
}

export type IdeWindowRequest = { cmd: "info" } | { cmd: "attach"; session: string };

export type IdeWindowResponse = { ok: true; data?: IdeWindowInfo } | { ok: false; error: string };

/**
 * How well a window's folders fit a session's working directory: the length
 * of the deepest folder that holds it; 1 when a folder is inside it instead
 * (a package opened on its own, the session started at the repository's
 * root); 0 when they have nothing to do with each other.
 */
export function folderFit(folders: string[], cwd: string): number {
	const within = (dir: string, parent: string) =>
		dir === parent || dir.startsWith(parent.endsWith("/") ? parent : `${parent}/`);
	let fit = 0;
	for (const folder of folders) {
		if (within(cwd, folder)) fit = Math.max(fit, folder.length + 1);
		else if (within(folder, cwd)) fit = Math.max(fit, 1);
	}
	return fit;
}
