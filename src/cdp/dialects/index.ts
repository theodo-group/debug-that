import type { Logger } from "../../logger/index.ts";
import { CdpClient, isAlreadyEnabledError } from "../client.ts";
import type { InspectorDialect, RuntimeName } from "../dialect.ts";
import { JscClient } from "../jsc-client.ts";
import { BunDialect } from "./bun.ts";
import { ChromeDialect } from "./chrome.ts";
import { NodeDialect } from "./node.ts";

export interface Inspector {
	cdp: CdpClient;
	dialect: InspectorDialect;
}

/**
 * Opens the inspector socket and pairs it with the dialect of the runtime
 * behind it. Without a hint the runtime is probed over the wire.
 */
export async function openInspector(
	wsUrl: string,
	runtimeHint: RuntimeName | undefined,
	logger?: Logger<"cdp">,
): Promise<Inspector> {
	const cdp = await CdpClient.connect(wsUrl, logger);
	const runtime = runtimeHint ?? (await probeRuntime(cdp));
	return { cdp, dialect: dialectFor(runtime, cdp) };
}

function dialectFor(runtime: RuntimeName, cdp: CdpClient): InspectorDialect {
	switch (runtime) {
		case "bun":
			return new BunDialect(cdp);
		case "chrome":
			return new ChromeDialect(cdp);
		case "node":
			return new NodeDialect(cdp);
	}
}

/**
 * Which runtime answers, by the domains it has. Only a browser has Browser.
 * Of the others, JavaScriptCore has an Inspector domain and Node.js none;
 * a Chrome page has one too, of its own, so the browser is asked for first.
 */
async function probeRuntime(cdp: CdpClient): Promise<RuntimeName> {
	if (await isBrowser(cdp)) return "chrome";
	try {
		await new JscClient(cdp).send("Inspector.enable");
		return "bun";
	} catch (err) {
		return isAlreadyEnabledError(err) ? "bun" : "node";
	}
}

async function isBrowser(cdp: CdpClient): Promise<boolean> {
	try {
		await cdp.send("Browser.getVersion");
		return true;
	} catch {
		return false;
	}
}

export { BunDialect } from "./bun.ts";
export { ChromeDialect } from "./chrome.ts";
export { NodeDialect } from "./node.ts";
