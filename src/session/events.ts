import type { ConsoleMessage, ExceptionEntry, PauseInfo } from "./types.ts";

/**
 * What a session announces as it happens, for observers that mirror it live
 * (the DAP bridge an IDE connects to) instead of asking after each command.
 */
export interface SessionEventMap {
	/** A launch or attach reached its target */
	started: undefined;
	/** Stopped, with the stack ready to read: a breakpoint, a step, an exception, a pause */
	paused: PauseInfo;
	/** Running again */
	resumed: undefined;
	/** The target is gone: it exited, was detached from, or is being restarted */
	ended: { exitCode?: number; restarting?: boolean };
	/** A breakpoint or logpoint was added, removed, toggled or bound; listBreakpoints() has the set */
	breakpointsChanged: undefined;
	/** Output the target printed */
	console: ConsoleMessage;
	/** An exception the target threw */
	exception: ExceptionEntry;
}

export type SessionEventName = keyof SessionEventMap;
type Handler<E extends SessionEventName> = (payload: SessionEventMap[E]) => void;

export class SessionEvents {
	private handlers = new Map<SessionEventName, Set<(payload: never) => void>>();

	/** Returns the function that unsubscribes */
	on<E extends SessionEventName>(event: E, handler: Handler<E>): () => void {
		let set = this.handlers.get(event);
		if (!set) {
			set = new Set();
			this.handlers.set(event, set);
		}
		const stored = handler as (payload: never) => void;
		set.add(stored);
		return () => set.delete(stored);
	}

	emit<E extends SessionEventName>(event: E, payload: SessionEventMap[E]): void {
		for (const handler of [...(this.handlers.get(event) ?? [])]) {
			try {
				(handler as Handler<E>)(payload);
			} catch {
				// An observer's failure must not break the session that told it
			}
		}
	}
}
