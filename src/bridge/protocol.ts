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
