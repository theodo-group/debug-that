/**
 * Starts VS Code (the installed one when found, else a downloaded build)
 * with this extension under development, on the debug-that repository, and
 * runs test/suite.ts in it. The extension runs the repository's own CLI.
 *
 *   bun run test                      (from vscode-extension/)
 *   VSCODE_PATH=/path/to/code bun run test
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runTests } from "@vscode/test-electron";

const extensionDevelopmentPath = path.resolve(import.meta.dir, "..");
const extensionTestsPath = path.join(extensionDevelopmentPath, "out/test/suite.js");
const repo = path.resolve(extensionDevelopmentPath, "..");

const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "debug-that-vscode-test-"));
fs.mkdirSync(path.join(userDataDir, "User"), { recursive: true });
fs.writeFileSync(
	path.join(userDataDir, "User/settings.json"),
	JSON.stringify({
		"debug-that.command": "bun",
		"debug-that.args": ["run", path.join(repo, "src/main.ts")],
		// The scenarios join by hand, but for the ones about following
		"debug-that.followAgent": false,
		"workbench.startupEditor": "none",
		"security.workspace.trust.enabled": false,
		"update.mode": "none",
		"telemetry.telemetryLevel": "off",
	}),
);

const installed = [
	"/Applications/Visual Studio Code.app/Contents/MacOS/Electron",
	"/Applications/Visual Studio Code.app/Contents/MacOS/Code",
	"/usr/share/code/code",
].find((p) => fs.existsSync(p));

try {
	await runTests({
		vscodeExecutablePath: process.env.VSCODE_PATH ?? installed,
		extensionDevelopmentPath,
		extensionTestsPath,
		launchArgs: [
			repo,
			"--disable-extensions",
			`--user-data-dir=${userDataDir}`,
			"--disable-workspace-trust",
			"--skip-welcome",
			"--skip-release-notes",
			"--disable-gpu",
		],
		extensionTestsEnv: {
			DBG_REPO: repo,
			DBG_DEMO_PACE_MS: process.env.DBG_DEMO_PACE_MS ?? "",
			DBG_SCENARIO: process.env.DBG_SCENARIO ?? "",
		},
	});
} catch (err) {
	console.error("VS Code scenarios failed:", err);
	process.exit(1);
} finally {
	fs.rmSync(userDataDir, { recursive: true, force: true });
}
