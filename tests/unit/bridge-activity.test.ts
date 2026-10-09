import { describe, expect, test } from "bun:test";
import { describeCommand } from "../../src/bridge/activity.ts";
import type { DaemonRequest } from "../../src/protocol/messages.ts";

const line = (req: unknown) => describeCommand(req as DaemonRequest);

describe("describeCommand", () => {
	test("shows a command close to how the agent typed it", () => {
		expect(line({ cmd: "break", args: { file: "app.js", line: 12, condition: "x > 3" } })).toBe(
			"break app.js:12 if x > 3",
		);
		expect(line({ cmd: "step", args: { mode: "into" } })).toBe("step into");
		expect(line({ cmd: "step", args: {} })).toBe("step over");
		expect(line({ cmd: "eval", args: { expression: "a + b" } })).toBe("eval a + b");
		expect(line({ cmd: "set", args: { name: "x", value: "5" } })).toBe("set x = 5");
		expect(line({ cmd: "launch", args: { command: ["node", "app.js"] } })).toBe(
			"launch node app.js",
		);
		expect(line({ cmd: "break-rm", args: { ref: "BP#2" } })).toBe("break-rm BP#2");
		expect(line({ cmd: "continue", args: {} })).toBe("continue");
	});

	test("leaves out what only reads, as the IDE shows that itself", () => {
		expect(line({ cmd: "state", args: {} })).toBeNull();
		expect(line({ cmd: "vars", args: {} })).toBeNull();
		expect(line({ cmd: "status" })).toBeNull();
	});
});
