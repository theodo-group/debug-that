import { join } from "node:path";

/** Directory where managed adapter binaries are stored. */
export function getManagedAdaptersDir(): string {
	const home = process.env.HOME ?? process.env.USERPROFILE ?? "/tmp";
	return join(home, ".debug-that", "adapters");
}
