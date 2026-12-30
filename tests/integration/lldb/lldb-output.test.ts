import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { $ } from "bun";
import { DapSession } from "../../../src/dap/session.ts";
import { continueToStop } from "../../helpers.ts";
import { HAS_LLDB } from "./has-lldb.ts";

const HAS_CC = Bun.which("cc") !== null;

/** Longer than continueToStop() waits, so that a stop that never comes is reported as such */
const TEST_TIMEOUT_MS = 20_000;

const SOURCE = resolve("tests/fixtures/c/unicode.c");
const BINARY = resolve("tests/fixtures/c/unicode");

describe.skipIf(!HAS_LLDB || !HAS_CC)("LLDB program output", () => {
	beforeAll(async () => {
		await $`cc -g -o ${BINARY} ${SOURCE}`;
	});

	afterAll(async () => {
		await $`rm -rf ${BINARY} ${BINARY}.dSYM`.nothrow().quiet();
	});

	test(
		"a breakpoint after non-ASCII output is reported",
		async () => {
			const session = new DapSession("lldb-test-unicode", "lldb");
			try {
				await session.launch([BINARY], { brk: true });
				await session.setBreakpoint(SOURCE, 7); // passed++, after the output is flushed
				await continueToStop(session);
				expect(session.getStatus().state).toBe("paused");
				expect(session.getStack()[0]?.line).toBe(7);
				const vars = await session.getVars();
				expect(vars.find((v) => v.name === "passed")?.value).toContain("1");
				expect(session.getConsoleMessages().some((m) => m.text.includes("✔ 1 passed"))).toBe(true);
			} finally {
				await session.stop();
			}
		},
		TEST_TIMEOUT_MS,
	);
});
