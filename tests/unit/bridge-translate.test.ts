// biome-ignore-all lint/suspicious/noTemplateCurlyInString: logpoint templates are text here
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	describePause,
	hitCountOf,
	localPath,
	logMessageToTemplate,
	pathBySuffix,
	stopReason,
	templateToLogMessage,
} from "../../src/bridge/translate.ts";

describe("stopReason", () => {
	test("names the session's pauses as DAP does", () => {
		expect(stopReason("step")).toBe("step");
		expect(stopReason("other")).toBe("breakpoint");
		expect(stopReason("breakpoint")).toBe("breakpoint");
		expect(stopReason("exception")).toBe("exception");
		expect(stopReason("promiseRejection")).toBe("exception");
		expect(stopReason("pause")).toBe("pause");
		expect(stopReason("entry")).toBe("entry");
		expect(stopReason("Break on start")).toBe("entry");
		expect(stopReason("exit code 3")).toBe("exit");
	});

	test("keeps what an adapter said in its own words", () => {
		expect(stopReason("data breakpoint")).toBe("data breakpoint");
	});
});

describe("describePause", () => {
	test("says where, by file name", () => {
		expect(describePause({ reason: "step", url: "file:///x/app.js", line: 4 })).toBe(
			"Paused on step at app.js:4",
		);
		expect(describePause({ reason: "pause" })).toBeUndefined();
	});
});

describe("hitCountOf", () => {
	test("takes a count, or a count from which on", () => {
		expect(hitCountOf("5")).toBe(5);
		expect(hitCountOf(">= 5")).toBe(5);
		expect(hitCountOf(">5")).toBe(6);
		expect(hitCountOf("")).toBeUndefined();
		expect(hitCountOf(undefined)).toBeUndefined();
	});

	test("refuses what the session cannot count", () => {
		expect(() => hitCountOf("%2")).toThrow("not supported");
		expect(() => hitCountOf("== 3")).toThrow("not supported");
	});
});

describe("log messages", () => {
	test("become one template literal, expressions in place", () => {
		expect(logMessageToTemplate("x is {x}")).toBe("`x is ${x}`");
		expect(logMessageToTemplate("{a.b} and {c[0]}")).toBe("`${a.b} and ${c[0]}`");
	});

	test("keep backticks, backslashes and escaped braces as text", () => {
		expect(logMessageToTemplate("`q` \\{not} C:\\dir")).toBe("`\\`q\\` {not} C:\\\\dir`");
		// A "$" before an interpolation is text: the line reads "cost $5"
		expect(logMessageToTemplate("cost ${price}")).toBe("`cost \\$${price}`");
	});

	test("come back from the template they made", () => {
		for (const message of [
			"x is {x}",
			"{a} {b}",
			"plain",
			"\\{literal\\} {v}",
			"`q` {x}",
			"${p}",
		]) {
			expect(templateToLogMessage(logMessageToTemplate(message))).toBe(message);
		}
	});

	test("show an agent's argument list whole", () => {
		expect(templateToLogMessage('"x =", x')).toBe('{"x =", x}');
	});
});

describe("localPath", () => {
	const dir = mkdtempSync(join(tmpdir(), "dbg-bridge-"));
	writeFileSync(join(dir, "app.js"), "");

	test("reads file URLs and paths on disk", () => {
		expect(localPath(`file://${dir}/app.js`)).toBe(join(dir, "app.js"));
		expect(localPath(join(dir, "app.js"))).toBe(join(dir, "app.js"));
		expect(localPath("app.js", dir)).toBe(join(dir, "app.js"));
	});

	test("takes a path from the root that only exists from the cwd, as Bun names files", () => {
		expect(localPath("/app.js", dir)).toBe(join(dir, "app.js"));
	});

	test("refuses what is not a file", () => {
		expect(localPath("node:fs")).toBeNull();
		expect(localPath("webpack://app/src/x.ts")).toBeNull();
		expect(localPath("missing.js", dir)).toBeNull();
		expect(localPath("")).toBeNull();
	});
});

describe("pathBySuffix", () => {
	test("finds the one path a short name stands for", () => {
		const paths = ["/p/src/app.js", "/p/lib/util.js"];
		expect(pathBySuffix("app.js", paths)).toBe("/p/src/app.js");
		expect(pathBySuffix("src/app.js", paths)).toBe("/p/src/app.js");
		expect(pathBySuffix("./src/app.js", paths)).toBe("/p/src/app.js");
	});

	test("matches whole names only, and nothing when several match", () => {
		expect(pathBySuffix("pp.js", ["/p/app.js"])).toBeNull();
		expect(pathBySuffix("app.js", ["/a/app.js", "/b/app.js"])).toBeNull();
	});
});
