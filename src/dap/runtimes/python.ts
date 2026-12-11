import { INJECT_INITIALIZED_TIMEOUT_MS } from "../../constants.ts";
import { pidOf } from "../../session/attach-target.ts";
import { UserError } from "../../util/user-error.ts";
import { parseHostPort, SpawnAdapterConnector, TcpAttachConnector } from "../connector.ts";
import type { DapConnectPlan, DapRuntimeConfig, UserLaunchInput } from "./types.ts";

function pyBin(): string {
	return Bun.which("python3") ? "python3" : "python";
}

export const debugpyConfig: DapRuntimeConfig = {
	launch({ program, args, cwd }: UserLaunchInput): DapConnectPlan {
		return {
			connector: new SpawnAdapterConnector([pyBin(), "-m", "debugpy.adapter"]),
			requestArgs: {
				program,
				args,
				cwd,
				console: "internalConsole",
				justMyCode: false,
			},
		};
	},

	// When the user runs `python -m debugpy --listen <port> ...`, the debuggee
	// process itself IS the DAP server — we connect directly over TCP instead
	// of spawning an adapter that would try (and fail) to proxy.
	//
	// A process started without debugpy is another matter: the adapter loads
	// debugpy into it, then debugs it as one it launched.
	attach(target: string): DapConnectPlan {
		const pid = pidOf(target);
		if (pid !== null) {
			return {
				connector: new SpawnAdapterConnector([pyBin(), "-m", "debugpy.adapter"]),
				requestArgs: { processId: pid, justMyCode: false },
				// It stops the process with a native debugger to load itself: tens of seconds
				readyWithinMs: INJECT_INITIALIZED_TIMEOUT_MS,
				// debugpy reports no failure of its own here: it just never becomes ready
				ifNotReady: new UserError(
					`debugpy could not load itself into process ${pid} (its Python, or the system, did not let it)`,
					"start the program with python -m debugpy --listen 5678 <script>, then dbg attach 5678 --runtime python",
				),
			};
		}
		const { host, port } = parseHostPort(target, "127.0.0.1");
		return {
			connector: new TcpAttachConnector(host, port),
			requestArgs: { justMyCode: false },
		};
	},
};
