import { describeIdeBridgeOnAdapter } from "../ide-bridge-adapter.ts";
import { HAS_LLDB } from "./has-lldb.ts";

describeIdeBridgeOnAdapter({
	label: "lldb",
	runtime: "lldb",
	command: ["tests/fixtures/c/hello"],
	source: "tests/fixtures/c/hello.c",
	line: 5,
	variable: { name: "x", value: "42" },
	nextLine: 6,
	skip: !HAS_LLDB,
});
