import { z } from "zod";
import { defineCommand } from "../cli/command.ts";
import { DaemonClient } from "../daemon/client.ts";
import { ensureDaemon } from "../daemon/spawn.ts";

defineCommand({
	name: "attach",
	description: "Attach to running process",
	usage: "attach <pid|port|host:port|ws-url>",

	notes: [
		"Examples:",
		"  dbg attach 9229                            a process started with node --inspect or bun --inspect",
		"  dbg attach <pid>                           a running process, no flag needed: Node.js, Python, or native through LLDB",
		"  dbg attach <pid> --runtime lldb            the native side (C++) of any process",
		"  dbg attach ws://localhost:6499/app         Bun, started with BUN_INSPECT='ws://localhost:6499/app?break=1'",
		"                                             (?break=1 holds it until dbg attaches, then pauses on its first statement)",
		"  dbg attach 9222                            a Chrome page (beta): Chrome started with --remote-debugging-port=9222",
		"                                             --user-data-dir=<dir>; with several pages open, the ws:// URL of one",
		"  dbg attach 5679 --runtime python           a program started with python3 -m debugpy --listen 5679 --wait-for-client app.py",
		"",
		"Python over a port needs --runtime python, and absolute paths in dbg break. debugpy takes its first connection as",
		"the client: do not probe the port, attach once it has printed its banner.",
		"dbg stop detaches and leaves an attached program running.",
	],
	category: "session",
	positional: {
		kind: "required",
		name: "target",
		description:
			"A running process (its pid, or pid:<n>), a listening debug server (port, host:port), or an inspector's ws:// URL",
	},
	flags: z.object({
		runtime: z.string().optional().meta({
			description:
				"Debug it as this runtime instead of what the process runs (lldb: the native side of any process)",
		}),
		timeout: z.coerce.number().optional().meta({
			description:
				"Seconds without a command before the daemon exits (0 = never; never while a target is live)",
		}),
	}),
	handler: async (ctx) => {
		const session = ctx.global.session;
		const target = ctx.positional;

		// A daemon with no live target takes the attach; one with a target says so
		await ensureDaemon(session, { timeout: ctx.flags.timeout });

		// Send attach command
		const client = new DaemonClient(session);
		const response = await client.request("attach", { target, runtime: ctx.flags.runtime });

		if (!response.ok) {
			console.error(`${response.error}`);
			if (response.suggestion) console.error(`  ${response.suggestion}`);
			return 1;
		}

		const data = response.data;

		if (ctx.global.json) {
			console.log(JSON.stringify(data, null, 2));
		} else {
			console.log(`Session "${session}" attached`);
			console.log(`Connected to ${data.wsUrl}`);
			if (data.target) console.log(`Target: pid ${data.target.pid}  ${data.target.command}`);
			if (data.page)
				console.log(`Target: page ${data.page.url}  ${JSON.stringify(data.page.title)}`);
		}

		return 0;
	},
});
