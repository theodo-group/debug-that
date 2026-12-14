import type { IdeTarget } from "./target.ts";

/**
 * Puts the extension into each of these editors, one line of report each.
 * Returns whether all of them took it.
 */
export async function installInEditors(
	targets: IdeTarget[],
	report: (line: string) => void,
): Promise<boolean> {
	let allDone = true;
	for (const target of targets) {
		try {
			await target.installExtension();
			report(`${target.label}: extension installed`);
		} catch (e) {
			allDone = false;
			report(`${target.label}: extension not installed (${(e as Error).message})`);
		}
	}
	return allDone;
}

/**
 * Takes the extension out of each of these editors that has it, one line of
 * report each. Returns whether none of them kept it.
 */
export async function uninstallFromEditors(
	targets: IdeTarget[],
	report: (line: string) => void,
): Promise<boolean> {
	let allDone = true;
	for (const target of targets) {
		try {
			if (!(await target.hasExtension())) {
				report(`${target.label}: no extension to remove`);
				continue;
			}
			await target.uninstallExtension();
			report(`${target.label}: extension removed`);
		} catch (e) {
			allDone = false;
			report(`${target.label}: extension not removed (${(e as Error).message})`);
		}
	}
	return allDone;
}
