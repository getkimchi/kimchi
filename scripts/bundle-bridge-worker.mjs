#!/usr/bin/env bun
//
// Put only the reconciliation worker and its build id into the share folder.
// The full bundle built by scripts/bundle-bridge.sh on macOS and Linux already
// contains the same two files; Windows releases need just this supported part.
//
// Usage: bun scripts/bundle-bridge-worker.mjs [--out DIRECTORY]

import { mkdirSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

const DEFAULT_OUT = "dist/share/kimchi/bridge/lib"
const USAGE = "Usage: bun scripts/bundle-bridge-worker.mjs [--out DIRECTORY]"

function parseOutputDirectory(args) {
	if (args.length === 0) return DEFAULT_OUT
	if (args.length === 2 && args[0] === "--out" && args[1]) return args[1]
	console.error(USAGE)
	process.exit(2)
}

const out = parseOutputDirectory(process.argv.slice(2))
const packageJson = JSON.parse(readFileSync("package.json", "utf8"))
const spec = packageJson.dependencies?.["@getkimchi/kimchi-bridge"]
const commit = typeof spec === "string" ? spec.split("#").at(-1) : undefined
if (!commit || !/^[0-9a-f]{40}$/.test(commit)) {
	console.error("Bridge dependency is not pinned to a full commit")
	process.exit(1)
}

const packageScript = pathToFileURL(resolve("node_modules/@getkimchi/kimchi-bridge/scripts/package.ts")).href
const { buildWorkerBundle, writeWorkerBuild } = await import(packageScript)

mkdirSync(out, { recursive: true })
await buildWorkerBundle(commit, join(out, "worker.mjs"))
writeWorkerBuild(commit, join(out, "worker.build"))

const writtenCommit = readFileSync(join(out, "worker.build"), "utf8").trim()
if (writtenCommit !== commit) {
	console.error(`Worker build file does not match the pinned bridge commit: ${writtenCommit}`)
	process.exit(1)
}

console.log(`bridge worker ${commit} -> ${out}`)
