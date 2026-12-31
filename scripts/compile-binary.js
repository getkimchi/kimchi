// Compile the CLI into a standalone Bun binary, embedding the Photon WASM.
// Run with Bun (its build API supports asset-import plugins; Node cannot):
//   bun scripts/compile-binary.js src/entry.ts [src/extensions/codemode/worker.ts ...] [--target bun-linux-arm64] --outfile dist/bin/kimchi [--external pkg]...
//
// Extra entrypoints (the codemode worker shim) are embedded at their
// build-relative paths so pi's `new Worker("./src/...")` resolves in $bunfs.
//
// photon_rs.js loads its WASM via `require('path').join(__dirname, 'photon_rs_bg.wasm')`
// — a build-machine path that doesn't exist at runtime. Instead of shipping the WASM
// next to the binary, the plugin below rewrites that one line to a Bun file import,
// which `--compile` embeds in the executable ($bunfs): the image code and its WASM
// always travel together, even if someone copies or replaces just the executable.

import { readdir, readFile, unlink } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import {
	collectConsoleLogTextsFromTree,
	collectFixedErrorMessagesFromTree,
	collectSourceFilePaths,
} from "./fixed-error-messages.js"
import { parseSentryDsn } from "./sentry-dsn.js"

let dsn
try {
	dsn = parseSentryDsn(process.env.KIMCHI_SENTRY_DSN)
} catch (error) {
	console.error(error.message)
	process.exit(1)
}
console.log(
	dsn === undefined ? "[build] error reporting: no DSN, reports stay off" : "[build] error reporting: DSN set",
)

const sourceDir = fileURLToPath(new URL("../src", import.meta.url))
let fixedErrorMessages
let sourceFiles
let consoleLogTexts
try {
	;[fixedErrorMessages, sourceFiles, consoleLogTexts] = await Promise.all([
		collectFixedErrorMessagesFromTree(sourceDir),
		collectSourceFilePaths(sourceDir),
		collectConsoleLogTextsFromTree(sourceDir),
	])
} catch (error) {
	console.error(error)
	process.exit(1)
}
console.log(`[build] error reporting: ${fixedErrorMessages.length} fixed error messages`)
console.log(`[build] error reporting: ${sourceFiles.length} source files`)
console.log(`[build] error reporting: ${consoleLogTexts.length} console log texts`)

// Local builds must embed a Bun that satisfies the declared engine: older
// runtimes have known fs.watch bugs (fd leaks, per-path watch registration
// costs) that shipped binaries avoid.
const { engines } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"))
if (engines?.bun && !Bun.semver.satisfies(Bun.version, engines.bun)) {
	console.error(`Bun ${Bun.version} does not satisfy engines.bun "${engines.bun}" — run \`bun upgrade\``)
	process.exit(1)
}

const DISK_PATH_LINE = "const path = require('path').join(__dirname, 'photon_rs_bg.wasm');"

const embedPhotonWasm = {
	name: "embed-photon-wasm",
	setup(build) {
		build.onLoad({ filter: /[/\\]@silvia-odwyer[/\\]photon-node[/\\]photon_rs\.js$/ }, async ({ path }) => {
			const source = await readFile(path, "utf8")
			if (!source.includes(DISK_PATH_LINE)) {
				throw new Error("Photon WASM loader changed; update the embed adapter in scripts/compile-binary.js")
			}
			return {
				contents: source.replace(
					DISK_PATH_LINE,
					'import photonWasmPath from "./photon_rs_bg.wasm" with { type: "file" };\nconst path = photonWasmPath;',
				),
				loader: "js",
			}
		})
	},
}

const { values, positionals } = parseArgs({
	args: process.argv.slice(2),
	allowPositionals: true,
	options: {
		target: { type: "string" },
		outfile: { type: "string" },
		external: { type: "string", multiple: true },
	},
})

if (positionals.length < 1) throw new Error("expected at least one entrypoint, e.g. src/entry.ts")
if (!values.outfile) throw new Error("--outfile is required")

const outputDirectory = dirname(values.outfile)
let filesBeforeBuild
try {
	filesBeforeBuild = new Set(await readdir(outputDirectory))
} catch (error) {
	if (error.code !== "ENOENT") throw error
	filesBeforeBuild = new Set()
}

const result = await Bun.build({
	entrypoints: positionals,
	target: "bun",
	sourcemap: "linked",
	external: values.external ?? [],
	define: {
		__KIMCHI_SENTRY_DSN__: JSON.stringify(dsn ?? ""),
		__KIMCHI_FIXED_ERROR_MESSAGES__: JSON.stringify(fixedErrorMessages),
		__KIMCHI_SOURCE_FILES__: JSON.stringify(sourceFiles),
		__KIMCHI_LOG_TEXTS__: JSON.stringify(consoleLogTexts),
	},
	plugins: [embedPhotonWasm],
	compile: {
		...(values.target ? { target: values.target } : {}),
		outfile: values.outfile,
		autoloadDotenv: false,
		autoloadBunfig: false,
		execArgv: ["--use-system-ca"],
	},
})

if (!result.success) {
	for (const log of result.logs) console.error(log)
	process.exit(1)
}

const sourceMapPaths = new Set(
	result.outputs
		.filter((output) => output.kind === "sourcemap" || output.path.endsWith(".map"))
		.map((output) => output.path),
)
if (sourceMapPaths.size === 0) {
	sourceMapPaths.add(`${values.outfile}.map`)
	for (const name of await readdir(outputDirectory)) {
		if (name.endsWith(".map") && !filesBeforeBuild.has(name)) sourceMapPaths.add(join(outputDirectory, name))
	}
}
let removedSourceMaps = 0
for (const path of sourceMapPaths) {
	try {
		await unlink(path)
		removedSourceMaps++
	} catch (error) {
		if (error.code !== "ENOENT") throw error
	}
}
console.log(`[build] source maps: embedded, ${removedSourceMaps} map file(s) removed`)
