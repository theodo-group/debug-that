import type { ConnectIntent, ConnectTarget, JsLogger, PageIdentity } from "../dialect.ts";
import { V8Dialect } from "./v8.ts";

/**
 * V8 as a Chrome page hosts it. A page is attached to while it runs: nothing
 * holds it at its start, and it has no end of its own, since a reload makes
 * a new context under the same target and only a closed tab closes the socket.
 * What it logs goes to its console alone, which dbg reads.
 */
export class ChromeDialect extends V8Dialect {
	readonly name = "chrome" as const;
	/** Extensions run their content scripts in the page */
	readonly internalUrlPrefix = "chrome-extension:";
	protected readonly log: JsLogger = (expression) => `console.log(${expression})`;

	async connect(
		_target: ConnectTarget,
		_intent: ConnectIntent,
		prepare: () => Promise<void>,
	): Promise<void> {
		await this.cdp.enableDomains();
		await prepare();
	}

	override async page(): Promise<PageIdentity | null> {
		const { targetInfo } = await this.cdp.send("Target.getTargetInfo");
		return { title: targetInfo.title, url: targetInfo.url };
	}
}
