// Builds what gets published to npm.
//
//   bun run build.ts                      the bundle Bun runs: dist/main.js
//   bun run build.ts --binaries           the bundle, and the npm packages under npm/:
//                                           npm/debug-that/     launcher + bundle, depends on
//                                                               the platform packages (optional)
//                                           npm/<os>-<arch>/    debug-that-<os>-<arch>, one
//                                                               standalone binary each
//   bun run build.ts --binaries=host      the same, for this machine's platform only
//   bun run build.ts --binaries=linux-x64,darwin-arm64
//
// The packages are published from npm/, never from the repository's root: the
// root package.json does not list the platform packages, so that `bun install`
// in a checkout does not download released binaries.
import { chmodSync, cpSync, existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { $ } from "bun";

const ROOT = import.meta.dir;
const OUT = join(ROOT, "npm");
const JAVA_DIR = "src/dap/adapters/java";
const JAVA_TARBALL = `${JAVA_DIR}/adapter-sources.tar.gz`;

/** What `bun build --compile` targets, and dbg runs on. No Windows: dbg talks over Unix sockets. */
const PLATFORMS = [
	{ os: "darwin", cpu: "arm64" },
	{ os: "darwin", cpu: "x64" },
	{ os: "linux", cpu: "x64", libc: "glibc" },
	{ os: "linux", cpu: "arm64", libc: "glibc" },
] as const;
type Platform = (typeof PLATFORMS)[number];

const platformName = (p: Platform) => `${p.os}-${p.cpu}`;
const packageName = (p: Platform) => `debug-that-${platformName(p)}`;

function selectPlatforms(value: string): Platform[] {
	if (value === "all") return [...PLATFORMS];
	const names = value === "host" ? [`${process.platform}-${process.arch}`] : value.split(",");
	return names.map((name) => {
		const platform = PLATFORMS.find((p) => platformName(p) === name);
		if (!platform) {
			const known = PLATFORMS.map(platformName).join(", ");
			throw new Error(`No binary is built for ${name}. Platforms: ${known}`);
		}
		return platform;
	});
}

const binariesFlag = process.argv.slice(2).find((a) => a.startsWith("--binaries"));
const platforms = binariesFlag ? selectPlatforms(binariesFlag.split("=")[1] ?? "all") : [];

const pkg = await Bun.file(join(ROOT, "package.json")).json();

function sizeMb(path: string): string {
	return `${(statSync(path).size / 1024 / 1024).toFixed(1)} MB`;
}

async function writeJson(path: string, value: unknown): Promise<void> {
	await Bun.write(path, `${JSON.stringify(value, null, 2)}\n`);
}

async function buildPlatformPackage(platform: Platform): Promise<void> {
	const dir = join(OUT, platformName(platform));
	const binary = join(dir, "bin", "dbg");
	mkdirSync(join(dir, "bin"), { recursive: true });

	await $`bun build src/main.ts --compile --target=bun-${platformName(platform)} --outfile ${binary}`.quiet();
	chmodSync(binary, 0o755);

	await writeJson(join(dir, "package.json"), {
		name: packageName(platform),
		version: pkg.version,
		description: `The dbg binary of debug-that for ${platform.os} ${platform.cpu}`,
		license: pkg.license,
		author: pkg.author,
		repository: pkg.repository,
		homepage: pkg.homepage,
		os: [platform.os],
		cpu: [platform.cpu],
		...("libc" in platform ? { libc: [platform.libc] } : {}),
		files: ["bin"],
	});
	await Bun.write(
		join(dir, "README.md"),
		`# ${packageName(platform)}\n\nThe \`dbg\` binary of [debug-that](${pkg.homepage}) for ${platform.os} ${platform.cpu}. Install \`debug-that\`, which picks the package of your platform.\n`,
	);
	cpSync(join(ROOT, "LICENSE"), join(dir, "LICENSE"));
	console.log(`  npm/${platformName(platform)}/bin/dbg  ${sizeMb(binary)}`);
}

/** The package users install: the root one, plus the platform packages as optional dependencies. */
async function buildMainPackage(): Promise<void> {
	const dir = join(OUT, "debug-that");
	for (const entry of ["bin", "dist", "README.md", "LICENSE"]) {
		cpSync(join(ROOT, entry), join(dir, entry), { recursive: true });
	}
	// The bundle and the binaries hold their dependencies: nothing else to install
	await writeJson(join(dir, "package.json"), {
		name: pkg.name,
		version: pkg.version,
		description: pkg.description,
		license: pkg.license,
		author: pkg.author,
		repository: pkg.repository,
		homepage: pkg.homepage,
		keywords: pkg.keywords,
		type: pkg.type,
		bin: pkg.bin,
		files: pkg.files,
		// Every platform, whichever were built now: the published package names them all
		optionalDependencies: Object.fromEntries(PLATFORMS.map((p) => [packageName(p), pkg.version])),
	});
	console.log("  npm/debug-that/");
}

// The Java adapter's sources travel as one file, embedded in the bundle's
// directory and in each binary; src/dap/adapters/java.ts imports it
await $`tar czf ${JAVA_TARBALL} -C ${JAVA_DIR} com/debugthat/adapter pom.xml`;
try {
	rmSync(join(ROOT, "dist"), { recursive: true, force: true });
	await $`bun build src/main.ts --outdir dist --target=bun`;

	if (platforms.length > 0) {
		rmSync(OUT, { recursive: true, force: true });
		console.log(`\nPackages for ${pkg.name}@${pkg.version}:`);
		for (const platform of platforms) {
			await buildPlatformPackage(platform);
		}
		await buildMainPackage();
	}
} finally {
	if (existsSync(JAVA_TARBALL)) rmSync(JAVA_TARBALL);
}
