// A program whose work happens in a child it forks, as dev servers and test runners do
import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";

const child = fork(fileURLToPath(new URL("./fork-child.js", import.meta.url)));
child.on("message", (message) => {
	console.log(`child says ${message.total}`);
	child.kill();
});
child.on("exit", () => process.exit(0));
