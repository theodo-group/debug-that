import { z } from "zod";
import { defineCommand } from "../cli/command.ts";
import { MAX_SOURCE_LINE_WIDTH } from "../constants.ts";
import { daemonRequest } from "../daemon/client.ts";
import { formatLocation } from "../formatter/path.ts";
import { childrenOf } from "../util/child-processes.ts";

defineCommand({
	name: "status",
	description: "Session info",
	category: "session",
	positional: { kind: "none" },
	flags: z.object({}),
	handler: async (ctx) => {
		const data = await daemonRequest(ctx.global.session, "status");
		if (!data) return 1;
		// Looked up here, for this one question: the daemon's status is polled by editors
		const children = data.pid ? childrenOf(data.pid) : [];
		if (children.length > 0) data.children = children;

		if (ctx.global.json) {
			console.log(JSON.stringify(data, null, 2));
		} else {
			const stateIcon =
				data.state === "paused" ? "Paused" : data.state === "running" ? "Running" : "Idle";
			console.log(`${stateIcon} — Session "${data.session}" — ${data.state}`);

			if (data.pid) console.log(`  PID: ${data.pid}`);
			if (data.command) console.log(`  Command: ${data.command}`);
			if (data.page) console.log(`  Page: ${data.page}`);
			if (data.wsUrl) console.log(`  Inspector: ${data.wsUrl}`);
			console.log(`  Uptime: ${Math.round(data.uptime)}s`);
			console.log(`  Scripts loaded: ${data.scriptCount}`);

			if (data.pauseInfo) {
				console.log(`  Paused: ${data.pauseInfo.reason} at ${formatLocation(data.pauseInfo)}`);
			}
			for (const child of data.children ?? []) {
				const command =
					child.command.length > MAX_SOURCE_LINE_WIDTH
						? `${child.command.slice(0, MAX_SOURCE_LINE_WIDTH)}…`
						: child.command;
				console.log(`  Child: ${child.pid}  ${command}`);
			}
			if (data.children?.length) {
				console.log("    -> To debug one: dbg --session <name> attach <pid>");
			}
			if (data.ideConnected) {
				console.log("  IDE: connected (its user sees and drives this session too)");
			}

			if (data.lastException) {
				const desc = data.lastException.description ?? data.lastException.text;
				const firstLine = desc.split("\n")[0] ?? desc;
				console.log(`  Last exception: ${firstLine}`);
			}
		}

		return 0;
	},
});
