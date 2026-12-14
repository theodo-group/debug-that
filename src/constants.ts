/**
 * Centralized timeout and limit constants.
 *
 * All timing values are in milliseconds unless otherwise noted.
 */

/** Default timeout for CDP/DAP/IPC requests before considering them failed. */
export const REQUEST_TIMEOUT_MS = 30_000;

/**
 * Safety net while waiting for a launched runtime to print its inspector URL.
 * The wait already ends when the child exits; this only bounds a child that
 * stays alive without inspecting. Generous because a busy machine starts slowly.
 */
export const INSPECTOR_TIMEOUT_MS = 20_000;

/**
 * How long a connecting inspector socket may stay silent before dbg drops
 * it and opens another. An inspector answers an upgrade within milliseconds.
 * Works around Bun 1.4.0 on macOS (seen 2026-10): under heavy launch/exit
 * churn it now and then leaves a fresh socket without any event from the
 * loop, while a new one opens at once. Remove, with CONNECT_ATTEMPTS and the
 * retry in CdpClient.connect, once a Bun without it is the oldest supported.
 */
export const CONNECT_SILENCE_MS = 1_000;
/** Connect attempts before giving up on an inspector that never answers */
export const CONNECT_ATTEMPTS = 3;

/**
 * How often a launcher reads a child's stderr file while waiting for Node's
 * inspector URL. A pipe would need no polling, but on Bun 1.4.0 (macOS, seen
 * 2026-10) a fresh pipe now and then stays deaf under heavy launch/exit
 * churn; see spawn() in the launcher. Go back to a pipe once that Bun is gone.
 */
export const STDERR_POLL_MS = 10;

/** Time to wait for the daemon socket file to appear after spawning the daemon process. */
export const SPAWN_TIMEOUT_MS = 5_000;

/** Interval between polls when waiting for the daemon socket to appear. */
export const SPAWN_POLL_INTERVAL_MS = 50;

/** How long the CLI keeps asking a live daemon that refuses its connection (a starved machine). */
export const CONNECT_RETRY_MS = 3_000;

/** Max number of internal bootstrap pauses to skip (Node.js v24+ --inspect-brk). */
export const MAX_INTERNAL_PAUSE_SKIPS = 5;

/** How far below a source line without code (a type, a comment) a breakpoint looks for one with code */
export const MAX_SOURCE_LINE_SLIDE = 100;

/** Default timeout for waitForState polling. */
export const STATE_WAIT_TIMEOUT_MS = 5_000;

/** How long a command whose stop is part of it (step, pause, run-to) waits for that stop */
export const WAIT_PAUSE_TIMEOUT_MS = 5_000;

/** How long `dbg continue` without --wait waits, to report a breakpoint hit right away */
export const WAIT_MAYBE_PAUSE_TIMEOUT_MS = 500;

/** Max console/exception messages to retain in memory per session. */
export const MAX_BUFFERED_MESSAGES = 1_000;

/** Number of oldest messages to drop at once when the buffer exceeds the limit.
 * Batch dropping avoids O(n) shift on every message. */
export const BUFFER_TRIM_BATCH = 100;

/** Max line width for source code display before horizontal trimming. */
export const MAX_SOURCE_LINE_WIDTH = 120;

/** Time to wait for the DAP "initialized" event during launch/attach. */
export const INITIALIZED_TIMEOUT_MS = 10_000;

/** The same wait when the adapter first loads itself into a running process (debugpy, by pid) */
export const INJECT_INITIALIZED_TIMEOUT_MS = 25_000;

/** Max request payload size (bytes) accepted by the daemon IPC server. */
export const MAX_REQUEST_SIZE = 1_048_576; // 1MB

/** Max bytes of adapter stderr to retain for error reporting. */
export const MAX_STDERR_BUFFER = 4_096;

/** Time an editor window has to say what it is (`dbg ide`): it answers from memory */
export const IDE_WINDOW_INFO_TIMEOUT_MS = 2_000;

/** Time an editor window has to join a session (`dbg ide attach`): it starts a debug session */
export const IDE_WINDOW_ATTACH_TIMEOUT_MS = 20_000;
