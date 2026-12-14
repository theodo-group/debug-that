import { MAX_INTERNAL_PAUSE_SKIPS } from "../../constants.ts";
import type { ConnectIntent, ConnectTarget, JsLogger, TargetEvents } from "../dialect.ts";
import { V8Dialect } from "./v8.ts";

/**
 * V8 as Node.js hosts it: a process that can be held at its start
 * (--inspect-brk), ends when its program does, and prints what it logs.
 */
export class NodeDialect extends V8Dialect {
	readonly name = "node" as const;
	readonly internalUrlPrefix = "node:";
	protected readonly log = nodeLog;

	/** Whether Node.js made its "Break on start" stop, wherever it landed */
	private startStopReported = false;
	/** The program's own context, among those V8 reports */
	private defaultContextId: number | null = null;

	override subscribe(events: TargetEvents): void {
		// Before the pause is forwarded: the session asks about it as it handles the stop
		this.cdp.on("Debugger.paused", (p) => {
			// A reason of Node.js's own, not in the protocol's list
			if ((p.reason as string) === "Break on start") this.startStopReported = true;
		});
		super.subscribe(events);
		// The program ended and only the connection keeps it alive (see letEndedProgramsExit)
		this.cdp.on("NodeRuntime.waitingForDisconnect", () => events.programEnded());
		// V8 reports every context, those of vm.createContext too (Jest makes one
		// per test file and drops it after); only the main one going is the program's
		this.cdp.on("Runtime.executionContextCreated", (p) => {
			if (p.context.auxData?.isDefault === true) this.defaultContextId = p.context.id;
		});
		this.cdp.on("Runtime.executionContextDestroyed", (p) => {
			if (this.defaultContextId === null || p.executionContextId === this.defaultContextId) {
				events.contextDestroyed();
			}
		});
	}

	async connect(
		target: ConnectTarget,
		intent: ConnectIntent,
		prepare: () => Promise<void>,
	): Promise<void> {
		await this.letEndedProgramsExit();
		if (intent.mode === "launch") {
			// dbg launches with --inspect-brk, holding the program until it connects
			await this.cdp.enableDomains();
			await prepare();
			// At the program's first stop: Node.js has set its flags up by then, and no code of the program ran
			const atFirstStop = intent.holdChildren ? async () => {} : () => this.letChildrenRun();
			if (intent.pauseAtEntry) await this.pauseAtEntry(target, atFirstStop);
			else await this.release(target, atFirstStop);
			return;
		}
		// An attached process says itself whether it is held
		const waited = await this.watchWaitingForDebugger();
		await this.cdp.enableDomains();
		await prepare();
		if (waited()) await this.pauseAtEntry(target);
	}

	// ── Handshake steps ───────────────────────────────────────────────

	/**
	 * A program that ends stays alive while a debugger is connected, "Waiting
	 * for the debugger to disconnect". Asking to hear of it lets dbg let go then
	 * (NodeRuntime.waitingForDisconnect), so it exits as it would without dbg.
	 */
	private async letEndedProgramsExit(): Promise<void> {
		try {
			await this.cdp.sendRaw("NodeRuntime.notifyWhenWaitingForDisconnect", { enabled: true });
		} catch {
			// Runtimes without the NodeRuntime domain do not wait
		}
	}

	/**
	 * child_process.fork() starts its child with the parent's own node flags,
	 * --inspect-brk among them: the child would wait for a debugger nobody
	 * sends, and the program hang. Takes the flag out of what the program
	 * hands on, before any of its code runs.
	 */
	private async letChildrenRun(): Promise<void> {
		await this.cdp.send("Runtime.evaluate", {
			expression:
				"process.execArgv = process.execArgv.filter((flag) => !/^--inspect(-brk|-wait)?(=|$)/.test(flag))",
			returnByValue: true,
		});
	}

	/**
	 * Whether the process is held until an inspector releases it (--inspect-brk,
	 * --inspect-wait), which Node reports as NodeRuntime.waitingForDebugger once
	 * NodeRuntime.enable arrives. Usually that comes before the reply, but not
	 * always; the inspector handles messages in order, so the notification is
	 * in by the time later commands are answered. Read the result after them.
	 */
	private async watchWaitingForDebugger(): Promise<() => boolean> {
		let waiting = false;
		const onWaiting = () => {
			waiting = true;
		};
		this.cdp.on("NodeRuntime.waitingForDebugger", onWaiting);
		try {
			await this.cdp.sendRaw("NodeRuntime.enable");
		} catch {
			// Runtimes without the NodeRuntime domain never hold
		}
		return () => {
			this.cdp.off("NodeRuntime.waitingForDebugger", onWaiting);
			return waiting;
		};
	}

	/**
	 * Older Node.js reports the --inspect-brk pause on Debugger.enable. Newer
	 * versions only hold the process: pause on its first statement, then
	 * release it. That first pause lands in node:internal bootstrap code.
	 * A held program pauses once released, however slow the machine, so the
	 * wait has no bound: it ends with that pause, or with the process gone.
	 */
	private async pauseAtEntry(
		target: ConnectTarget,
		atFirstStop: () => Promise<void> = async () => {},
	): Promise<void> {
		await target.guardEntry();
		if (!target.isPaused()) {
			const stopped = target.nextStop();
			await this.cdp.send("Debugger.pause");
			await this.cdp.send("Runtime.runIfWaitingForDebugger");
			await stopped;
		}
		for (let skips = 0; skips < MAX_INTERNAL_PAUSE_SKIPS; skips++) {
			if (!target.isPaused() || !target.pauseInfo?.url?.startsWith(this.internalUrlPrefix)) break;
			// Node.js stops "on start" in the next function it calls once the entry
			// module is ready: the program's, usually. Now and then it is one of its
			// loader's, when a command of ours is handled in between; running on
			// from there would run the program
			if (this.startStopReported) target.entryIsNextScript();
			const stopped = target.nextStop();
			await this.cdp.send("Debugger.resume");
			await stopped;
		}
		if (target.isPaused()) await atFirstStop();
	}

	/**
	 * --inspect-brk stops the program once released ("Break on start"), and
	 * older Node.js already on Debugger.enable: run on from that stop.
	 * (--inspect-wait would not stop, but then ignores Debugger.pause too.)
	 */
	private async release(target: ConnectTarget, atFirstStop: () => Promise<void>): Promise<void> {
		if (!target.isPaused()) {
			const stopped = target.nextStop();
			await this.cdp.send("Runtime.runIfWaitingForDebugger");
			await stopped;
		}
		if (!target.isPaused()) return;
		await atFirstStop();
		const resumed = target.waitUntilResumed();
		await this.cdp.send("Debugger.resume");
		await resumed;
	}
}

/** node:inspector's console reaches inspector clients only, where console.log also prints */
const nodeLog: JsLogger = (expression) =>
	`process.getBuiltinModule("node:inspector").console.log(${expression})`;
