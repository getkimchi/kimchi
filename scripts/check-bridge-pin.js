#!/usr/bin/env node
/**
 * check-bridge-pin — fail when the kimchi-bridge library pin, lockfile, and
 * bundled bridge metadata drift apart.
 *
 * Everything is local: package.json, pnpm-lock.yaml, and the version metadata
 * in scripts/bundle-bridge.sh. pnpm installs the pinned source, and trusted
 * maintainers update the metadata; this check does not re-hash installed files.
 * Every new bridge commit requires a new VERSION so installed plugins refresh.
 *
 * Usage:
 *   node scripts/check-bridge-pin.js [--self-test]
 * Exit codes: 1 pin mismatch / not pinned / cannot verify (fails closed),
 *             2 usage or local I/O error.
 */

import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

let parseAllDocuments
try {
	const require = createRequire(import.meta.url)
	parseAllDocuments = require("yaml").parseAllDocuments
} catch (error) {
	console.error(
		`check-bridge-pin: could not load the yaml dependency; run pnpm install (${error instanceof Error ? error.message : String(error)})`,
	)
	process.exit(2)
}

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..")
const BRIDGE_PACKAGE = "@getkimchi/kimchi-bridge"

/** Read the bundled package VERSION from scripts/bundle-bridge.sh. */
export function parseBundledVersion(bundleScript) {
	const match = bundleScript.match(/^VERSION=(\S+)$/m)
	if (!match) return undefined
	const version = match[1]
	return version ? version : undefined
}

/** Read the commit this VERSION labels. */
export function parseVersionCommit(bundleScript) {
	return bundleScript.match(/^VERSION_COMMIT=(\S+)$/m)?.[1]
}

/** Parse the append-only local VERSION-to-commit history. */
export function versionHistory(bundleScript) {
	const entries = []
	for (const line of bundleScript.split("\n")) {
		if (!line.startsWith("# VERSION_HISTORY=")) continue
		const match = line.match(/^# VERSION_HISTORY=(\S+) ([0-9a-f]{40})$/)
		if (!match) return { error: `invalid VERSION_HISTORY entry: ${line}` }
		entries.push({ version: match[1], sha: match[2] })
	}
	return { entries }
}

/** Accept only the canonical full-SHA GitHub dependency form. */
export function pinCommit(spec) {
	if (spec === undefined) return { error: `package.json has no ${BRIDGE_PACKAGE} dependency` }
	if (spec.startsWith("link:") || spec.startsWith("file:"))
		return { development: true, location: spec.replace(/^(link|file):/, "") }
	const match = spec.match(/^github:getkimchi\/kimchi-bridge#([0-9a-f]+)$/)
	if (!match)
		return {
			error: `unsupported ${BRIDGE_PACKAGE} spec "${spec}": pin the bridge commit as github:getkimchi/kimchi-bridge#<full-sha>`,
		}
	const sha = match[1]
	if (sha.length !== 40)
		return {
			error: `the bridge pin "${spec}" must be a full 40-hex commit sha, not a short revision`,
		}
	return { sha }
}

/** Read the root importer's bridge resolution without contacting the package host. */
export function lockfilePin(lockfileText, packageJsonSpec) {
	let lockfile
	try {
		const documents = parseAllDocuments(lockfileText)
		for (const document of documents) {
			if (document.errors.length > 0) throw document.errors[0]
		}
		const rootImporters = documents
			.map((document) => document.toJS())
			.filter((candidate) => {
				const importer = candidate?.importers?.["."]
				if (!importer) return false
				// pnpm 12 writes a package-manager-only root in a separate document.
				return Object.keys(importer).some((key) => key !== "configDependencies" && key !== "packageManagerDependencies")
			})
		if (rootImporters.length > 1) {
			return { error: "pnpm-lock.yaml has multiple root importers; expected exactly one" }
		}
		lockfile = rootImporters[0]
	} catch (error) {
		return {
			error: `could not parse pnpm-lock.yaml: ${error instanceof Error ? error.message : String(error)}`,
			kind: "io",
		}
	}
	const dependency = lockfile?.importers?.["."]?.dependencies?.[BRIDGE_PACKAGE]
	if (!dependency) return { error: `pnpm-lock.yaml has no root ${BRIDGE_PACKAGE} dependency` }
	if (dependency.specifier !== packageJsonSpec)
		return {
			error: `pnpm-lock.yaml specifier "${dependency.specifier}" does not match package.json "${packageJsonSpec}": run pnpm install and commit the updated lockfile`,
		}
	const match = dependency.version?.match(
		/^https:\/\/codeload\.github\.com\/getkimchi\/kimchi-bridge\/tar\.gz\/([0-9a-f]{40})(?:\(|$)/,
	)
	if (!match)
		return {
			error: `unsupported ${BRIDGE_PACKAGE} lockfile resolution "${dependency.version}": expected the pinned codeload tarball`,
		}
	return { sha: match[1] }
}

/** Check package.json, lockfile and bundle label history consistently. */
export function evaluate({ packageJsonSpec, lockfile, bundleScript }) {
	const version = parseBundledVersion(bundleScript)
	if (!version) return { ok: false, reason: "scripts/bundle-bridge.sh has no VERSION pin" }
	const pin = pinCommit(packageJsonSpec)
	if (pin.error) return { ok: false, reason: pin.error }
	if (pin.development)
		return {
			ok: false,
			reason: `development link, not pinned: ${BRIDGE_PACKAGE} points at a local checkout (${pin.location}); pin the bridge commit for ${version} with github:getkimchi/kimchi-bridge#<full-sha>`,
		}
	const locked = lockfilePin(lockfile, packageJsonSpec)
	if (locked.error) return { ok: false, reason: locked.error, kind: locked.kind }
	if (locked.sha !== pin.sha)
		return {
			ok: false,
			reason: `pnpm-lock.yaml resolves bridge commit ${locked.sha} but package.json pins ${pin.sha}: run pnpm install and commit the updated lockfile`,
		}
	const labelled = parseVersionCommit(bundleScript)
	if (labelled !== pin.sha)
		return {
			ok: false,
			reason: labelled
				? `bundle label ${version} names bridge commit ${labelled} but package.json pins ${pin.sha}: give the new commit a new VERSION in scripts/bundle-bridge.sh and set VERSION_COMMIT to it (installed plugins update only when the label changes)`
				: `scripts/bundle-bridge.sh has no VERSION_COMMIT for package label ${version}: set it to the pinned commit ${pin.sha}`,
		}
	const history = versionHistory(bundleScript)
	if (history.error) return { ok: false, reason: history.error }
	const reused = history.entries.find((entry) => entry.version === version && entry.sha !== pin.sha)
	if (reused)
		return {
			ok: false,
			reason: `VERSION ${version} already names bridge commit ${reused.sha}, but package.json now pins ${pin.sha}: choose a new VERSION so installed plugins refresh`,
		}
	if (!history.entries.some((entry) => entry.version === version && entry.sha === pin.sha))
		return {
			ok: false,
			reason: `append "# VERSION_HISTORY=${version} ${pin.sha}" to scripts/bundle-bridge.sh; entries are append-only`,
		}
	return {
		ok: true,
		reason: `package.json, pnpm-lock.yaml and bundle label all name bridge commit ${pin.sha}`,
	}
}

function main() {
	const selfTest = process.argv.includes("--self-test")
	if (process.argv.length > 2 && !selfTest) usage()
	if (selfTest) return runSelfTest()
	let inputs
	try {
		const packageJson = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"))
		inputs = {
			packageJsonSpec: packageJson.dependencies?.[BRIDGE_PACKAGE],
			lockfile: readFileSync(join(REPO_ROOT, "pnpm-lock.yaml"), "utf8"),
			bundleScript: readFileSync(join(REPO_ROOT, "scripts", "bundle-bridge.sh"), "utf8"),
		}
	} catch (error) {
		fatal(`could not read local bridge pins: ${error instanceof Error ? error.message : String(error)}`, 2)
	}
	const result = evaluate(inputs)
	if (result.ok) {
		console.log(`check-bridge-pin: ${result.reason}`)
		return 0
	}
	if (result.kind === "io") fatal(result.reason, 2)
	console.error(`check-bridge-pin: ${result.reason}`)
	return 1
}

function usage() {
	console.error("Usage: node scripts/check-bridge-pin.js [--self-test]")
	process.exit(2)
}

function fatal(message, code) {
	console.error(`check-bridge-pin: ${message}`)
	process.exit(code)
}

const PIN_A = "0000000000000000000000000000000000000000"
const PIN_B = "ffffffffffffffffffffffffffffffffffffffff"
const SPEC_A = `github:getkimchi/kimchi-bridge#${PIN_A}`
const PACKAGED = `VERSION=v0.1.0-rc.0\nVERSION_COMMIT=${PIN_A}\n# VERSION_HISTORY=v0.1.0-rc.0 ${PIN_A}\n`

function lockfile({ spec = SPEC_A, sha = PIN_A, version } = {}) {
	return `importers:\n  .:\n    dependencies:\n      '@getkimchi/kimchi-bridge':\n        specifier: ${spec}\n        version: ${version ?? `https://codeload.github.com/getkimchi/kimchi-bridge/tar.gz/${sha}(ws@8.22.0)`}\n`
}

function runSelfTest() {
	const fixtures = [
		{
			name: "matching package pin passes",
			given: { packageJsonSpec: SPEC_A, lockfile: lockfile(), bundleScript: PACKAGED },
			expect: (r) => r.ok === true && r.reason.includes(PIN_A) && r.reason.includes("pnpm-lock.yaml"),
		},
		{
			name: "root importer in a later YAML document passes",
			given: {
				packageJsonSpec: SPEC_A,
				lockfile: `packageManagerDependencies: {}\n---\n${lockfile()}`,
				bundleScript: PACKAGED,
			},
			expect: (r) => r.ok === true,
		},
		{
			name: "package-manager root importer and later project root pass",
			given: {
				packageJsonSpec: SPEC_A,
				lockfile: `importers:\n  .:\n    configDependencies: {}\n    packageManagerDependencies:\n      pnpm:\n        specifier: 12.16.1\n        version: 12.16.1\n---\n${lockfile()}`,
				bundleScript: PACKAGED,
			},
			expect: (r) => r.ok === true,
		},
		{
			name: "conflicting root importers fail when the approved pin is first",
			given: {
				packageJsonSpec: SPEC_A,
				lockfile: `${lockfile()}---\n${lockfile({ sha: PIN_B })}`,
				bundleScript: PACKAGED,
			},
			expect: (r) => r.ok === false && r.reason.includes("multiple root importers"),
		},
		{
			name: "conflicting root importers fail when the approved pin is last",
			given: {
				packageJsonSpec: SPEC_A,
				lockfile: `${lockfile({ sha: PIN_B })}---\n${lockfile()}`,
				bundleScript: PACKAGED,
			},
			expect: (r) => r.ok === false && r.reason.includes("multiple root importers"),
		},
		{
			name: "a new commit cannot reuse VERSION",
			given: {
				packageJsonSpec: SPEC_A,
				lockfile: lockfile(),
				bundleScript: PACKAGED.replace(
					`# VERSION_HISTORY=v0.1.0-rc.0 ${PIN_A}`,
					`# VERSION_HISTORY=v0.1.0-rc.0 ${PIN_B}`,
				),
			},
			expect: (r) => r.ok === false && r.reason.includes("choose a new VERSION"),
		},
		{
			name: "a new commit with a new VERSION passes",
			given: {
				packageJsonSpec: SPEC_A,
				lockfile: lockfile(),
				bundleScript: PACKAGED.replace(
					`# VERSION_HISTORY=v0.1.0-rc.0 ${PIN_A}`,
					`# VERSION_HISTORY=v0.1.0-rc.0 ${PIN_B}\n# VERSION_HISTORY=v0.1.0-rc.1 ${PIN_A}`,
				).replace("VERSION=v0.1.0-rc.0", "VERSION=v0.1.0-rc.1"),
			},
			expect: (r) => r.ok === true,
		},
		{
			name: "lockfile tarball drift fails",
			given: { packageJsonSpec: SPEC_A, lockfile: lockfile({ sha: PIN_B }), bundleScript: PACKAGED },
			expect: (r) => r.ok === false && r.reason.includes("resolves bridge commit") && r.reason.includes(PIN_B),
		},
		{
			name: "suffix-free lockfile tarball passes",
			given: {
				packageJsonSpec: SPEC_A,
				lockfile: lockfile({ version: `https://codeload.github.com/getkimchi/kimchi-bridge/tar.gz/${PIN_A}` }),
				bundleScript: PACKAGED,
			},
			expect: (r) => r.ok === true,
		},
		{
			name: "lockfile specifier drift fails",
			given: {
				packageJsonSpec: `github:getkimchi/kimchi-bridge#${PIN_B}`,
				lockfile: lockfile(),
				bundleScript: PACKAGED,
			},
			expect: (r) => r.ok === false && r.reason.includes("specifier") && r.reason.includes("pnpm install"),
		},
		{
			name: "a new package commit under the previous label fails",
			given: {
				packageJsonSpec: SPEC_A,
				lockfile: lockfile(),
				bundleScript: PACKAGED.replace(PIN_A, PIN_B),
			},
			expect: (r) =>
				r.ok === false && r.reason.includes("new VERSION") && r.reason.includes(PIN_A) && r.reason.includes(PIN_B),
		},
		{
			name: "a package label that names no commit fails",
			given: {
				packageJsonSpec: SPEC_A,
				lockfile: lockfile(),
				bundleScript: "VERSION=v0.1.0-rc.0\n",
			},
			expect: (r) => r.ok === false && r.reason.includes("VERSION_COMMIT"),
		},
		{
			name: "an unsupported lockfile resolution fails",
			given: {
				packageJsonSpec: SPEC_A,
				lockfile: lockfile({ version: "0.1.0" }),
				bundleScript: PACKAGED,
			},
			expect: (r) => r.ok === false && r.reason.includes("lockfile resolution"),
		},
		{
			name: "a missing lockfile dependency fails",
			given: { packageJsonSpec: SPEC_A, lockfile: "importers: {}\n", bundleScript: PACKAGED },
			expect: (r) => r.ok === false && r.reason.includes("no root"),
		},
		{
			name: "a malformed lockfile fails without throwing",
			given: { packageJsonSpec: SPEC_A, lockfile: "importers: [\n", bundleScript: PACKAGED },
			expect: (r) => r.ok === false && r.reason.includes("could not parse") && r.kind === "io",
		},
		{
			name: "development link fails as not pinned",
			given: {
				packageJsonSpec: "link:../kimchi-bridge-k1pin",
				lockfile: lockfile(),
				bundleScript: PACKAGED,
			},
			expect: (r) => r.ok === false && r.reason.includes("development link, not pinned"),
		},
		{
			name: "file: spec fails as not pinned",
			given: {
				packageJsonSpec: "file:./vendor/bridge",
				lockfile: lockfile(),
				bundleScript: PACKAGED,
			},
			expect: (r) => r.ok === false && r.reason.includes("development link, not pinned"),
		},
		{
			name: "short sha pin fails",
			given: {
				packageJsonSpec: "github:getkimchi/kimchi-bridge#0123456",
				lockfile: lockfile(),
				bundleScript: PACKAGED,
			},
			expect: (r) => r.ok === false && r.reason.includes("full 40-hex"),
		},
		{
			name: "registry spec fails as unsupported",
			given: {
				packageJsonSpec: "^0.1.0",
				lockfile: lockfile(),
				bundleScript: PACKAGED,
			},
			expect: (r) => r.ok === false && r.reason.includes("unsupported"),
		},
		{
			name: "bundle script without VERSION fails",
			given: {
				packageJsonSpec: SPEC_A,
				lockfile: lockfile(),
				bundleScript: "#!/bin/sh\n",
			},
			expect: (r) => r.ok === false && r.reason.includes("no VERSION pin"),
		},
	]
	let failures = 0
	for (const fixture of fixtures) {
		const result = evaluate(fixture.given)
		if (!fixture.expect(result)) {
			failures++
			console.error(`check-bridge-pin --self-test: fixture "${fixture.name}" failed: ${JSON.stringify(result)}`)
		}
	}
	if (failures) {
		console.error(`check-bridge-pin --self-test: ${failures}/${fixtures.length} fixtures failed`)
		return 1
	}
	console.log(`check-bridge-pin --self-test: ${fixtures.length} fixtures OK`)
	return 0
}

process.exit(main())
