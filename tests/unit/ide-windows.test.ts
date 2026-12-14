import { describe, expect, test } from "bun:test";
import { folderFit } from "../../src/bridge/protocol.ts";
import { type IdeWindow, windowFor } from "../../src/ide/windows.ts";

function window(editor: string, ...folders: string[]): IdeWindow {
	return { editor, folders, sessions: [], follow: true, socket: `/tmp/${editor}.sock` };
}

describe("folderFit", () => {
	test("a folder that holds the working directory fits, the deeper the better", () => {
		expect(folderFit(["/work/app"], "/work/app")).toBeGreaterThan(0);
		expect(folderFit(["/work/app"], "/work/app/packages/api")).toBeGreaterThan(0);
		expect(folderFit(["/work/app/packages/api"], "/work/app/packages/api")).toBeGreaterThan(
			folderFit(["/work/app"], "/work/app/packages/api"),
		);
	});

	test("a folder inside the working directory fits, weakly", () => {
		const weak = folderFit(["/work/app/packages/api"], "/work/app");
		expect(weak).toBeGreaterThan(0);
		expect(weak).toBeLessThan(folderFit(["/work/app"], "/work/app"));
	});

	test("a folder that only shares a prefix does not fit", () => {
		expect(folderFit(["/work/app"], "/work/app-two")).toBe(0);
		expect(folderFit(["/work/other"], "/work/app")).toBe(0);
		expect(folderFit([], "/work/app")).toBe(0);
	});
});

describe("windowFor", () => {
	test("picks the window open on the session's folder", () => {
		const windows = [window("Cursor", "/work/other"), window("VS Code", "/work/app")];
		expect(windowFor(windows, "/work/app/src")?.editor).toBe("VS Code");
	});

	test("prefers the window open closest to it", () => {
		const windows = [window("VS Code", "/work"), window("Cursor", "/work/app")];
		expect(windowFor(windows, "/work/app")?.editor).toBe("Cursor");
	});

	test("no window when none has anything to do with it", () => {
		expect(windowFor([window("VS Code", "/work/other")], "/work/app")).toBeNull();
		expect(windowFor([], "/work/app")).toBeNull();
	});
});
