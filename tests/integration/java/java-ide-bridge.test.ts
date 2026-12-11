import { describeIdeBridgeOnAdapter } from "../ide-bridge-adapter.ts";
import { HAS_JAVA } from "./helpers.ts";

describeIdeBridgeOnAdapter({
	label: "java",
	runtime: "java",
	command: ["tests/fixtures/java/Hello.java"],
	source: "tests/fixtures/java/Hello.java",
	line: 9,
	variable: { name: "x", value: "42" },
	nextLine: 10,
	skip: !HAS_JAVA,
});
