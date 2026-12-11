import { describeIdeBridgeOnAdapter } from "../ide-bridge-adapter.ts";

const HAS_DEBUGPY = Bun.spawnSync(["python3", "-c", "import debugpy"]).exitCode === 0;

describeIdeBridgeOnAdapter({
	label: "python",
	runtime: "python",
	command: ["tests/fixtures/python/hello.py"],
	source: "tests/fixtures/python/hello.py",
	line: 8,
	variable: { name: "x", value: "42" },
	nextLine: 9,
	skip: !HAS_DEBUGPY,
});
