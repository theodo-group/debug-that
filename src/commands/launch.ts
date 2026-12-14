import { z } from "zod";
import { defineCommand } from "../cli/command.ts";
import { DaemonClient } from "../daemon/client.ts";
import { ensureDaemon } from "../daemon/spawn.ts";
import { formatLocation } from "../formatter/path.ts";
import { detectRuntime } from "../util/detect-runtime.ts";

defineCommand({
	name: "launch",
	description: "Start + attach debugger",
	usage: "launch [--brk] [--children] <command...>",
	notes: [
		"Examples:",
		"  dbg launch --brk node app.js",
		"  dbg launch --brk tsx src/app.ts            TypeScript: breakpoints and source in .ts, through source maps",
		"  dbg launch --brk bun app.ts",
		"  dbg launch --brk ./my-cli --flag           an executable built by bun build --compile (else --runtime bun)",
		"  dbg launch --brk python3 app.py            through debugpy",
		"  dbg launch --brk --runtime lldb ./program  C, C++, Rust, Swift",
		"  dbg launch --brk --runtime java ./program  needs dbg install java once",
		"",
		"The runtime is told from the command for JavaScript and Python. Everything after the program's name goes to it unchanged.",
		"Without --brk the program runs until a breakpoint: a short script may end before you set one.",
		"dbg status lists the processes the program started; --children holds each Node.js one at its first line.",
	],
	category: "session",
	positional: { kind: "variadic", name: "command", required: true, commandLine: true },
	flags: z.object({
		brk: z.boolean().optional().meta({ description: "Pause at first line" }),
		port: z.coerce.number().optional().meta({ description: "Inspector port" }),
		timeout: z.coerce.number().optional().meta({
			description:
				"Seconds without a command before the daemon exits (0 = never; never while a target is live)",
		}),
		runtime: z.string().optional().meta({ description: "Runtime override" }),
		children: z.boolean().optional().meta({
			description:
				"Hold the Node.js processes the program starts at their first line, to debug with dbg attach <pid>",
		}),
	}),
	handler: async (ctx) => {
		const session = ctx.global.session;
		const command = ctx.positional;

		// Auto-detect runtime from command if --runtime not specified
		const detection = detectRuntime({ command, explicitRuntime: ctx.flags.runtime });
		const runtime = detection?.runtime;
		const launchCommand = detection?.stripInterpreter ? command.slice(1) : command;

		if (detection?.hint) {
			console.error(detection.hint);
		}

		// Ensure daemon is running — auto-cleans stale sockets if daemon is dead
		await ensureDaemon(session, { timeout: ctx.flags.timeout });

		// Send launch command to daemon
		const client = new DaemonClient(session);
		const response = await client.request("launch", {
			command: launchCommand,
			brk: ctx.flags.brk || false,
			port: ctx.flags.port,
			runtime,
			children: ctx.flags.children,
		});

		if (!response.ok) {
			console.error(`${response.error}`);
			if (response.suggestion) console.error(`  ${response.suggestion}`);
			return 1;
		}

		// Format output
		const data = response.data;

		if (ctx.global.json) {
			console.log(JSON.stringify(data, null, 2));
		} else {
			console.log(`Session "${session}" started (pid ${data.pid})`);
			if (data.paused && data.pauseInfo) {
				console.log(`Paused at ${formatLocation(data.pauseInfo)}`);
			} else {
				console.log("Running");
			}
		}

		return 0;
	},
});
