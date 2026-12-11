/**
 * The child processes of a program, for a session to say what else there is
 * to debug: a dev server's work often happens in a process it starts.
 */
export function childrenOf(pid: number): { pid: number; command: string }[] {
	const result = Bun.spawnSync(["ps", "-A", "-o", "pid=,ppid=,args="], { stderr: "ignore" });
	if (result.exitCode !== 0) return [];
	const children: { pid: number; command: string }[] = [];
	for (const line of result.stdout.toString().split("\n")) {
		const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
		if (match && Number(match[2]) === pid) {
			children.push({ pid: Number(match[1]), command: match[3] ?? "" });
		}
	}
	return children;
}
