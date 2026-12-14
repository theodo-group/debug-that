import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { freeLoopbackPort } from "../../helpers.ts";

const MACOS_CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

/** The Chrome to test against: CHROME_PATH, the macOS application, or one on PATH; null when none */
export const CHROME: string | null =
	process.env.CHROME_PATH ||
	(existsSync(MACOS_CHROME) ? MACOS_CHROME : null) ||
	["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"]
		.map((name) => Bun.which(name))
		.find((path) => path !== null) ||
	null;

if (!CHROME) {
	console.warn(
		"Chrome tests skipped: no Chrome found. Set CHROME_PATH, or have google-chrome or chromium on PATH.",
	);
}

/** The page of tests/fixtures/web: a counter that ticks, and logs each tick */
export const TICKER_PAGE = pathToFileURL(resolve("tests/fixtures/web/index.html")).href;

/** What Chrome lists at /json/list */
export interface ChromeTarget {
	id: string;
	type: string;
	title: string;
	url: string;
	webSocketDebuggerUrl: string;
}

export interface Chrome {
	port: number;
	pid: number;
	/** The ticker page's inspector */
	pageWsUrl: string;
	targets(): Promise<ChromeTarget[]>;
	/** Opens one more tab, as a user would */
	openPage(url: string): Promise<ChromeTarget>;
	/** Resolves once the ticker has ticked again from now on: the page runs */
	ticksOn(): Promise<void>;
	/** Whether the browser is still up and serving its debugging port */
	alive(): Promise<boolean>;
}

const READY_TIMEOUT_MS = 20_000;

/**
 * Runs the body against a headless Chrome of its own, open on the ticker
 * page: its own port and profile, so that nothing is shared with a Chrome
 * the machine runs, nor with the test next to it (a pause stops the page for
 * every client). Only this Chrome is ended.
 */
export async function withChrome(fn: (chrome: Chrome) => Promise<void>): Promise<void> {
	if (!CHROME) throw new Error("No Chrome found");
	const port = freeLoopbackPort();
	const profile = mkdtempSync(join(tmpdir(), "dbg-chrome-"));
	const child = Bun.spawn(
		[
			CHROME,
			"--headless=new",
			`--remote-debugging-port=${port}`,
			`--user-data-dir=${profile}`,
			"--no-first-run",
			"--no-default-browser-check",
			// CI containers run as root, without the kernel features the sandbox needs
			...(process.platform === "linux" ? ["--no-sandbox", "--disable-gpu"] : []),
			TICKER_PAGE,
		],
		{ stdout: "ignore", stderr: "ignore" },
	);
	const base = `http://127.0.0.1:${port}`;
	const targets = async (): Promise<ChromeTarget[]> =>
		(await (await fetch(`${base}/json/list`)).json()) as ChromeTarget[];
	const ticker = async (): Promise<ChromeTarget | undefined> =>
		(await targets().catch(() => [])).find((t) => t.type === "page" && t.url === TICKER_PAGE);

	try {
		// The page's script runs once its title says so
		const page = await until(async () => {
			const target = await ticker();
			return target?.title.startsWith("tick") ? target : undefined;
		}, "Chrome did not load the ticker page");
		await fn({
			port,
			pid: child.pid,
			pageWsUrl: page.webSocketDebuggerUrl,
			targets,
			openPage: async (url) =>
				(await (await fetch(`${base}/json/new?${url}`, { method: "PUT" })).json()) as ChromeTarget,
			ticksOn: async () => {
				const before = (await ticker())?.title;
				await until(
					async () => ((await ticker())?.title !== before ? true : undefined),
					"The page does not tick",
				);
			},
			alive: async () =>
				child.exitCode === null &&
				(await fetch(`${base}/json/version`).then(
					(r) => r.ok,
					() => false,
				)),
		});
	} finally {
		child.kill();
		await child.exited;
		rmSync(profile, { recursive: true, force: true });
	}
}

/** Polls until the probe answers something */
async function until<T>(probe: () => Promise<T | undefined>, otherwise: string): Promise<T> {
	const deadline = Date.now() + READY_TIMEOUT_MS;
	for (;;) {
		const value = await probe();
		if (value !== undefined) return value;
		if (Date.now() > deadline) throw new Error(`${otherwise} within ${READY_TIMEOUT_MS}ms`);
		await Bun.sleep(25);
	}
}
