import { readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { isPackagedBinaryExecPath } from "./update/packaged-binary.js"

/** Root of the tree this module was loaded from: the repo root for source runs; inside the bundle for binaries. */
export const SOURCE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")

/** A kimchi source checkout: in-tree package.json keeps the unreleased placeholder version. */
export function isSourceCheckout(dir: string): boolean {
	try {
		const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf-8")) as {
			name?: unknown
			version?: unknown
		}
		// The placeholder version is load-bearing: real versions are stamped at
		// build time in CI (canary as 0.0.0-canary.<date>.<sha>, releases from the
		// tag via scripts/set-version.js), so the in-tree package.json must stay
		// 0.0.0. A committed bump would silently classify every source run from
		// that tree as a release — losing commit/branch/dirty and naming a version
		// whose tag may not exist.
		return pkg.name === "@kimchi-dev/cli" && pkg.version === "0.0.0"
	} catch {
		// No readable package.json here: a bundled binary.
		return false
	}
}

/** True for a source run: the unpackaged interpreter loaded from a kimchi source checkout. */
export function isSourceRun(sourceRoot: string, execPath: string = process.execPath): boolean {
	return !isPackagedBinaryExecPath(execPath) && isSourceCheckout(sourceRoot)
}
