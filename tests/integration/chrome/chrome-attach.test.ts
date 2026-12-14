import { describe, expect, test } from "bun:test";
import { CdpClient } from "../../../src/cdp/client.ts";
import { consoleShows, withSession } from "../../helpers.ts";
import { Agent } from "../../ide-harness.ts";
import { CHROME, TICKER_PAGE, withChrome } from "./chrome.ts";

/** Starting a browser, and a dozen CLI commands in the first scenario */
const TIMEOUT_MS = 60_000;

/**
 * Attach to a page of a running Chrome (beta). Each test owns its browser:
 * tests in a file run concurrently, and a pause stops the page for everyone
 * attached to it.
 */
describe.skipIf(!CHROME)("Chrome attach", () => {
	test(
		"the CLI attaches by ws url, stops on a breakpoint, inspects, and leaves Chrome running",
		() =>
			withChrome(async (chrome) => {
				const agent = new Agent("chrome-attach-cli");
				try {
					const attached = await agent.run("attach", chrome.pageWsUrl);
					expect(attached).toContain('Session "chrome-attach-cli" attached');
					expect(attached).toContain(`Target: page ${TICKER_PAGE}`);
					expect(attached).not.toContain("error");
					const status = await agent.json<{ state: string; page: string }>("status");
					expect(status).toMatchObject({ state: "running", page: TICKER_PAGE });

					expect(await agent.run("break", "app.js:3")).toContain("BP#1 set at");
					// The ticker reaches the line within a tick, whether before this command or during it
					const state = await agent.run("continue", "--wait", "20");
					expect(state).toMatch(/Paused at .*app\.js:3:\d+ \(breakpoint\)/);
					expect(state).toContain("count += 1");
					expect(state).toContain("tick");

					expect(await agent.run("vars")).toMatch(/count\s+\d+/);
					const before = Number((await agent.json<{ value: string }>("eval", "count")).value);
					expect(before).toBeGreaterThan(0);
					expect(await agent.run("step")).toMatch(/app\.js:4:\d+ \(step\)/);
					expect((await agent.json<{ value: string }>("eval", "count")).value).toBe(
						String(before + 1),
					);
					expect(await agent.run("break-ls")).toMatch(/BP#1 .*app\.js:3/);
					expect(await agent.run("console")).toContain('"tick"');

					await agent.run("break-rm", "all");
					expect(await agent.run("continue")).toContain("Running");
					expect((await agent.json<{ state: string }>("status")).state).toBe("running");
				} finally {
					await agent.run("stop");
				}
				// Attached, not launched: the browser is not dbg's to end, and its page runs on
				expect(await chrome.alive()).toBe(true);
				await chrome.ticksOn();
			}),
		TIMEOUT_MS,
	);

	test(
		"attaching by port takes the browser's single page",
		() =>
			withChrome((chrome) =>
				withSession("chrome-attach-port", async (session) => {
					// The list has more than the page: the browser's own UI, at times a worker
					const result = await session.attach(String(chrome.port));
					expect(result.wsUrl).toBe(chrome.pageWsUrl);
					expect(result.page?.url).toBe(TICKER_PAGE);
					expect(result.page?.title).toStartWith("tick");
					expect(result.target).toBeUndefined();
					expect(session.runtime).toBe("chrome");
					expect(session.state).toBe("running");
					await consoleShows(session, ["tick"]);

					await session.setBreakpoint("app.js", 3);
					await session.waitForState("paused");
					expect(session.pauseInfo?.reason).toBe("breakpoint");
					const snapshot = await session.buildState({ vars: true, stack: true });
					expect(snapshot.stack?.[0]?.functionName).toBe("tick");
					expect(snapshot.vars?.map((v) => v.name)).toContain("count");
				}),
			),
		TIMEOUT_MS,
	);

	test(
		"attaching by port to a browser with several pages lists them",
		() =>
			withChrome(async (chrome) => {
				const second = await chrome.openPage("about:blank");
				await withSession("chrome-attach-pages", async (session) => {
					const refused = await session.attach(String(chrome.port)).catch((err) => err);
					expect(refused.message).toContain("2 pages open");
					expect(refused.message).toContain(`${TICKER_PAGE}  ${chrome.pageWsUrl}`);
					expect(refused.message).toContain(`about:blank  ${second.webSocketDebuggerUrl}`);
					expect(refused.next).toBe("dbg attach <ws:// URL of the page to debug>");
					expect(session.state).toBe("idle");

					await session.attach(chrome.pageWsUrl);
					expect(session.state).toBe("running");
				});
			}),
		TIMEOUT_MS,
	);

	test(
		"a resume by another client of the page shows as running",
		() =>
			withChrome((chrome) =>
				withSession("chrome-attach-shared", async (session) => {
					await session.attach(chrome.pageWsUrl);
					const bp = await session.setBreakpoint("app.js", 3);
					await session.waitForState("paused");
					// Or the next tick would stop on it again
					await session.removeBreakpoint(bp.ref);

					const other = await CdpClient.connect(chrome.pageWsUrl);
					try {
						await other.send("Debugger.enable");
						await other.send("Debugger.resume");
						await session.waitForState("running");
						expect(session.getStatus().pauseInfo).toBeUndefined();
					} finally {
						other.disconnect();
					}
					await chrome.ticksOn();
				}),
			),
		TIMEOUT_MS,
	);
});
