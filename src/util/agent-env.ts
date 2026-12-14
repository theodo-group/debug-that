/**
 * Whether an AI agent runs this process, going by what agent harnesses put
 * in the environment of the commands they start.
 *
 * Most harnesses read a command's output through a pipe, which is enough to
 * tell on its own. This is for the ones that hand the command a terminal:
 * to an agent, colors are noise it pays for.
 *
 * A terminal opened from inside an agent's session (an editor the agent
 * started) inherits these variables, and reads as an agent: the mistake
 * costs a human their colors, which `--color` gives back.
 */
export function runningUnderAgent(env: Record<string, string | undefined> = process.env): boolean {
	return AGENT_VARIABLES.some((name) => isSet(env[name]));
}

/**
 * One variable is enough. AI_AGENT is the one harnesses share; the others
 * are each harness's own, kept for the versions that do not set it.
 */
const AGENT_VARIABLES = [
	"AI_AGENT",
	// Claude Code
	"CLAUDECODE",
	"CLAUDE_CODE",
	// Cursor
	"CURSOR_AGENT",
	"CURSOR_TRACE_ID",
	// Codex
	"CODEX_SANDBOX",
	"CODEX_CI",
	"CODEX_THREAD_ID",
	// GitHub Copilot
	"COPILOT_CLI",
	"COPILOT_AGENT_SESSION_ID",
	// opencode
	"OPENCODE",
	"OPENCODE_CLIENT",
	// Gemini CLI
	"GEMINI_CLI",
	// Antigravity, Augment
	"ANTIGRAVITY_AGENT",
	"AUGMENT_AGENT",
];

function isSet(value: string | undefined): boolean {
	return value !== undefined && value !== "" && value !== "0" && value !== "false";
}
