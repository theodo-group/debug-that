import { describe, expect, test } from "bun:test";
import type { SessionEventName } from "../../src/session/events.ts";
import { consoleShows, stepTo, withPausedSession } from "../helpers.ts";

const FIXTURE = "tests/fixtures/js/step-app.js";

/** A restart is the same program run again: what was set for it stays set. Run per runtime. */
export function restartScenarios(runtime: "node" | "bun"): void {
	const paused = (name: string, fn: Parameters<typeof withPausedSession>[2]) =>
		withPausedSession(`test-restart-${name}-${runtime}`, FIXTURE, fn, runtime);

	describe(`restart (${runtime})`, () => {
		test("breakpoints stay under their refs and stop the next run", () =>
			paused("keeps", async (session) => {
				const plain = await session.setBreakpoint(FIXTURE, 12);
				const conditional = await session.setBreakpoint(FIXTURE, 5, { condition: "x === 99" });

				const result = await session.restart();
				expect(result.paused).toBe(true);
				expect(
					session.listBreakpoints().map((bp) => [bp.ref, bp.line, bp.condition ?? null]),
				).toEqual([
					[plain.ref, 12, null],
					[conditional.ref, 5, "x === 99"],
				]);

				// The condition came along: line 5 runs with x = 1 and does not stop
				await session.continue();
				await session.waitForState("paused");
				expect(session.getStatus().pauseInfo?.line).toBe(12);
				expect(session.listBreakpoints().every((bp) => !bp.pending)).toBe(true);
			}));

		test("a breakpoint set after a restart gets a ref no kept one has", () =>
			paused("refs", async (session) => {
				const first = await session.setBreakpoint(FIXTURE, 12);
				await session.restart();
				const second = await session.setBreakpoint(FIXTURE, 11);
				expect(second.ref).not.toBe(first.ref);
				expect(session.listBreakpoints().map((bp) => bp.ref)).toEqual([first.ref, second.ref]);
			}));

		test("a disabled breakpoint stays disabled, and a logpoint keeps logging", () =>
			paused("disabled", async (session) => {
				const off = await session.setBreakpoint(FIXTURE, 10);
				await session.toggleBreakpoint(off.ref);
				const log = await session.setLogpoint(FIXTURE, 12, '"c is " + c');
				const stop = await session.setBreakpoint(FIXTURE, 13);

				await session.restart();
				await session.continue();
				await session.waitForState("paused");
				expect(session.getStatus().pauseInfo?.line).toBe(13);
				expect(session.listBreakpoints().find((bp) => bp.ref === off.ref)?.disabled).toBe(true);
				expect(session.listBreakpoints().map((bp) => bp.ref)).toContain(log.ref);
				expect(session.listBreakpoints().map((bp) => bp.ref)).toContain(stop.ref);
				await consoleShows(session, ["c is 2"]);
			}));

		// Bun's entry pause is on that statement already; V8's is before it, and it
		// reaches the statement in a pause before the script that takes no step
		test.if(runtime === "node")(
			"stepping goes on from a breakpoint on the program's first statement",
			() =>
				paused("first", async (session) => {
					await session.setBreakpoint(FIXTURE, 9);
					await session.restart();
					// Now and then Node.js misses its stop before the statement, and the entry is on it
					if (session.getStack()[0]?.line !== 9) {
						await session.continue();
						await session.waitForState("paused");
					}
					expect(session.getStack()[0]?.line).toBe(9);
					await stepTo(session, "over");
					expect(session.getStack()[0]?.line).toBe(10);
				}),
		);

		test("a step from the entry of the next run can be followed by another", () =>
			paused("entry-step", async (session) => {
				await session.setBreakpoint(FIXTURE, 13);
				await session.restart();
				await stepTo(session, "over");
				const first = session.getStack()[0]?.line;
				await stepTo(session, "over");
				expect(session.getStack()[0]?.line).not.toBe(first);
				await session.continue();
				await session.waitForState("paused");
				expect(session.getStack()[0]?.line).toBe(13);
			}));

		test("a breakpoint switched off and on again still stops the program", () =>
			paused("reenabled", async (session) => {
				const bp = await session.setBreakpoint(FIXTURE, 11);
				await session.toggleBreakpoint(bp.ref);
				await session.toggleBreakpoint(bp.ref);
				expect(session.listBreakpoints().map((b) => [b.ref, b.line, b.disabled ?? false])).toEqual([
					[bp.ref, 11, false],
				]);
				await session.continue();
				await session.waitForState("paused");
				expect(session.getStack()[0]?.line).toBe(11);

				// Across a restart too: switched off in one run, on in the next
				await session.toggleBreakpoint(bp.ref);
				await session.restart();
				await session.toggleBreakpoint(bp.ref);
				await session.continue();
				await session.waitForState("paused");
				expect(session.getStack()[0]?.line).toBe(11);
			}));

		test("observers see it resume and pause again, never end", () =>
			paused("events", async (session) => {
				const seen: SessionEventName[] = [];
				for (const event of ["paused", "resumed", "ended"] as const) {
					session.events.on(event, () => seen.push(event));
				}
				await session.restart();
				expect(seen).toEqual(["resumed", "paused"]);
			}));

		test("told not to pause on entry, the next run goes straight to its breakpoints", () =>
			paused("run", async (session) => {
				await session.setBreakpoint(FIXTURE, 12);
				const stops: Array<number | undefined> = [];
				session.events.on("paused", (info) => stops.push(info.line));
				await session.restart({ brk: false });
				await session.waitUntilStopped();
				expect(stops).toEqual([12]);
			}));
	});
}
