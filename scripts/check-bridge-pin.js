#!/usr/bin/env node
/**
 * check-bridge-pin — fail when the kimchi-bridge library pin and the bundled
 * bridge release drift apart (reconcile-out-of-process plan, K1: "One schema
 * implementation": Kimchi's capture path and the shipped bridge bundle must
 * come from the same bridge commit).
 *
 * The library pin is the `@getkimchi/kimchi-bridge` spec in package.json
 * (`github:getkimchi/kimchi-bridge#<full-sha>`); the bundled release is the
 * `VERSION` pin in scripts/bundle-bridge.sh. The check resolves the release
 * tag's commit with `git ls-remote` and compares. A bundle built from the pinned
 * package has no tag: its label must name the pinned commit (`VERSION_COMMIT`),
 * so a pin change cannot ship under the label of the previous one.
 *
 * Usage:
 *   node scripts/check-bridge-pin.js [--self-test]
 * Exit codes: 1 pin mismatch / not pinned / cannot verify (fails closed),
 *             2 usage or local I/O error.
 *
 * --self-test runs the fixture suite below (match, mismatch, development link,
 * unresolvable tag, network failure) without touching the network — the same
 * convention as check-acp-wire.mjs, because `vitest run --dir src` does not
 * crawl scripts/.
 */

import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..")
const BRIDGE_REPO = "https://github.com/getkimchi/kimchi-bridge"
/** A stalled `git ls-remote` must fail closed within this bound, not hang the job. */
const LS_REMOTE_TIMEOUT_MS = 30_000

/**
 * GitHub API headers. Anonymous calls share a 60/hour limit per IP, which CI runners
 * exhaust and GitHub answers with HTTP 403, so send the workflow's GITHUB_TOKEN when set.
 */
function githubHeaders(env = process.env) {
	const headers = { Accept: "application/vnd.github+json" }
	if (env.GITHUB_TOKEN) headers.Authorization = `Bearer ${env.GITHUB_TOKEN}`
	return headers
}

/** Read the bundled release VERSION from scripts/bundle-bridge.sh. */
export function parseBundledVersion(bundleScript) {
	const match = bundleScript.match(/^VERSION=(\S+)$/m)
	if (!match) return undefined
	const version = match[1]
	return version ? version : undefined
}

/**
 * The commit the package-source label was assigned to. On a user's machine the updater reinstalls
 * the plugins only when the label differs from the installed one, and the bundled installer copies
 * a release only when no directory of that label exists, so a new commit under the previous label
 * would never reach an installed plugin.
 */
export function parseVersionCommit(bundleScript) {
	return bundleScript.match(/^VERSION_COMMIT=(\S+)$/m)?.[1]
}

/** Read how bundle-bridge.sh obtains its payload. Untagged development packages are built from
 *  the same pinned package.json commit as the inline library; release assets resolve by tag. */
export function parseBundleSource(bundleScript) {
	return bundleScript.match(/^SOURCE=(\S+)$/m)?.[1] ?? "release"
}

/**
 * The commit the package.json pin names. Only `github:getkimchi/kimchi-bridge#<full 40-hex sha>`
 * is a valid pin; anything else (link:, file:, a bare version, another host) is reported as
 * unpinned rather than guessed at.
 */
export function pinCommit(spec) {
	if (spec === undefined) return { error: "package.json has no @getkimchi/kimchi-bridge dependency" }
	if (spec.startsWith("link:") || spec.startsWith("file:"))
		return { development: true, location: spec.replace(/^(link|file):/, "") }
	const match = spec.match(/^github:getkimchi\/kimchi-bridge#([0-9a-f]+)$/)
	if (!match)
		return {
			error: `unsupported @getkimchi/kimchi-bridge spec "${spec}": pin the release commit as github:getkimchi/kimchi-bridge#<full-sha>`,
		}
	const sha = match[1]
	if (sha.length !== 40)
		return {
			error: `the bridge pin "${spec}" must be a full 40-hex commit sha, not a short revision`,
		}
	return { sha }
}

/** Resolve a release tag to its commit; undefined when the tag does not exist. */
export function resolveTagCommit(version, runLsRemote = lsRemote) {
	const ref = `refs/tags/${version}^{}`
	let output
	try {
		output = runLsRemote(ref)
	} catch (error) {
		return { error: `could not resolve tag ${version}: ${error.message}` }
	}
	const line = output
		.split("\n")
		.map((l) => l.trim())
		.find((l) => l.length > 0)
	if (!line) return { error: `tag ${version} not found on ${BRIDGE_REPO}` }
	const [sha, listedRef] = line.split(/\s+/)
	if (!/^[0-9a-f]{40}$/.test(sha ?? "") || listedRef !== ref)
		return { error: `unexpected ls-remote output for ${ref}: ${line}` }
	return { sha }
}

/**
 * One `git ls-remote`. `git` and the timeout are injectable so the self-test
 * can drive the real execFileSync timeout against a hanging fake executable.
 */
function lsRemote(ref, { git = "git", timeoutMs = LS_REMOTE_TIMEOUT_MS } = {}) {
	return execFileSync(git, ["ls-remote", BRIDGE_REPO, ref], {
		encoding: "utf8",
		maxBuffer: 1024 * 1024,
		// Fail closed instead of stalling the whole CI job on a hung network call.
		timeout: timeoutMs,
	})
}

/** Verify that a full-SHA package pin names a real public commit, with bounded network time. */
async function resolvePackageCommit(sha, { fetchImpl = fetch, timeoutMs = 30_000 } = {}) {
	try {
		const response = await fetchImpl(`https://api.github.com/repos/getkimchi/kimchi-bridge/commits/${sha}`, {
			signal: AbortSignal.timeout(timeoutMs),
			headers: githubHeaders(),
		})
		if (!response.ok) return { error: `could not resolve pinned bridge commit ${sha}: HTTP ${response.status}` }
		const body = await response.json()
		if (body.sha !== sha) {
			return {
				error: `pinned bridge commit ${sha} resolved as a different commit ${body.sha}`,
			}
		}
		return { sha }
	} catch (error) {
		return {
			error: `could not resolve pinned bridge commit ${sha}: ${error instanceof Error ? error.message : String(error)}`,
		}
	}
}

/** Hash one installed file exactly as Git hashes the corresponding blob. */
function localBlobSha(path) {
	const stat = lstatSync(path)
	const content = stat.isSymbolicLink() ? Buffer.from(readlinkSync(path)) : readFileSync(path)
	return createHash("sha1").update(`blob ${content.length}\0`).update(content).digest("hex")
}

/** Compare every pinned source blob with the installed package, not only its self-reported build marker. */
async function verifyPackageTree(sha, packageRoot, { fetchImpl = fetch, timeoutMs = 30_000 } = {}) {
	try {
		const response = await fetchImpl(
			`https://api.github.com/repos/getkimchi/kimchi-bridge/git/trees/${sha}?recursive=1`,
			{ signal: AbortSignal.timeout(timeoutMs), headers: githubHeaders() },
		)
		if (!response.ok) return { error: `could not resolve pinned bridge tree ${sha}: HTTP ${response.status}` }
		const body = await response.json()
		if (body.truncated !== false || !Array.isArray(body.tree))
			return { error: "pinned bridge tree listing is incomplete" }
		// pnpm deliberately excludes these two repository-manager files from installed tarballs.
		const blobs = body.tree.filter(
			(entry) => entry.type === "blob" && entry.path !== ".gitignore" && entry.path !== "pnpm-lock.yaml",
		)
		if (!blobs.length || blobs.some((entry) => !/^[0-9a-f]{40}$/.test(entry.sha) || !entry.path))
			return { error: "pinned bridge tree contains invalid blob metadata" }
		for (const entry of blobs) {
			let actual
			try {
				actual = localBlobSha(join(packageRoot, entry.path))
			} catch (error) {
				return { error: `installed bridge tree is missing ${entry.path}: ${error.message}` }
			}
			if (actual !== entry.sha) return { error: `installed bridge tree differs from pinned commit at ${entry.path}` }
		}
		return { ok: true }
	} catch (error) {
		return {
			error: `could not verify pinned bridge tree ${sha}: ${error instanceof Error ? error.message : String(error)}`,
		}
	}
}

/**
 * The one decision this check makes. Resolves to { ok: true } or
 * { ok: false, reason } — reasons are printed verbatim by the CLI.
 */
export async function evaluate({
	packageJsonSpec,
	bundleScript,
	runLsRemote = lsRemote,
	runCommitCheck = resolvePackageCommit,
	runTreeCheck = runCommitCheck === resolvePackageCommit ? verifyPackageTree : undefined,
	packageRoot = join(REPO_ROOT, "node_modules", "@getkimchi", "kimchi-bridge"),
}) {
	const version = parseBundledVersion(bundleScript)
	if (!version) return { ok: false, reason: "scripts/bundle-bridge.sh has no VERSION pin" }
	const pin = pinCommit(packageJsonSpec)
	if (pin.error) return { ok: false, reason: pin.error }
	if (pin.development)
		return {
			ok: false,
			reason: `development link, not pinned: @getkimchi/kimchi-bridge points at a local checkout (${pin.location}); pin the release commit for ${version} with github:getkimchi/kimchi-bridge#<full-sha>`,
		}
	if (parseBundleSource(bundleScript) === "package") {
		const labelled = parseVersionCommit(bundleScript)
		if (labelled !== pin.sha)
			return {
				ok: false,
				reason: labelled
					? `bundle label ${version} names bridge commit ${labelled} but package.json pins ${pin.sha}: give the new commit a new VERSION in scripts/bundle-bridge.sh and set VERSION_COMMIT to it (installed plugins update only when the label changes)`
					: `scripts/bundle-bridge.sh has no VERSION_COMMIT for package label ${version}: set it to the pinned commit ${pin.sha}`,
			}
		const checked = await runCommitCheck(pin.sha)
		if (checked.error) return { ok: false, reason: checked.error }
		if (checked.sha !== pin.sha)
			return {
				ok: false,
				reason: `pinned bridge commit ${pin.sha} resolved as a different commit ${checked.sha}`,
			}
		if (runTreeCheck) {
			const tree = await runTreeCheck(pin.sha, packageRoot)
			if (tree.error) return { ok: false, reason: tree.error }
		}
		return {
			ok: true,
			reason: `inline library and worker bundle both build from pinned commit ${pin.sha}`,
		}
	}
	const tag = resolveTagCommit(version, runLsRemote)
	if (tag.error) return { ok: false, reason: tag.error }
	if (tag.sha !== pin.sha)
		return {
			ok: false,
			reason: `bridge pin mismatch: package.json pins ${pin.sha} but release ${version} is ${tag.sha}`,
		}
	return { ok: true, reason: `bridge pin matches release ${version} (${tag.sha})` }
}

async function main() {
	const selfTest = process.argv.includes("--self-test")
	if (process.argv.length > 2 && !selfTest) usage()
	if (selfTest) return runSelfTest()
	let spec
	let packageJson
	try {
		packageJson = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"))
		spec = packageJson.dependencies?.["@getkimchi/kimchi-bridge"]
	} catch (error) {
		fatal(`could not read package.json: ${error.message}`, 2)
	}
	let bundleScript
	try {
		bundleScript = readFileSync(join(REPO_ROOT, "scripts", "bundle-bridge.sh"), "utf8")
	} catch (error) {
		fatal(`could not read scripts/bundle-bridge.sh: ${error.message}`, 2)
	}
	const result = await evaluate({ packageJsonSpec: spec, bundleScript })
	if (result.ok) {
		console.log(`check-bridge-pin: ${result.reason}`)
		return 0
	}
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

const BUNDLED = "VERSION=v0.1.0-rc.30\nSHA256=abc\n"
const PIN_A = "0000000000000000000000000000000000000000"
const PIN_B = "ffffffffffffffffffffffffffffffffffffffff"
const PACKAGED = `SOURCE=package\nVERSION=v0.1.0-rc.0\nVERSION_COMMIT=${PIN_A}\n`

async function runSelfTest() {
	const fixtures = [
		{
			name: "matching pin passes",
			given: { packageJsonSpec: `github:getkimchi/kimchi-bridge#${PIN_A}`, bundleScript: BUNDLED },
			lsRemote: () => `${PIN_A}\trefs/tags/v0.1.0-rc.30^{}\n`,
			expect: (r) => r.ok === true,
		},
		{
			name: "mismatched pin fails",
			given: { packageJsonSpec: `github:getkimchi/kimchi-bridge#${PIN_B}`, bundleScript: BUNDLED },
			lsRemote: () => `${PIN_A}\trefs/tags/v0.1.0-rc.30^{}\n`,
			expect: (r) => r.ok === false && r.reason.includes("mismatch") && r.reason.includes(PIN_A),
		},
		{
			name: "package source uses the library commit for the worker bundle too",
			given: {
				packageJsonSpec: `github:getkimchi/kimchi-bridge#${PIN_A}`,
				bundleScript: PACKAGED,
			},
			lsRemote: () => {
				throw new Error("package source must not resolve a release tag")
			},
			runCommitCheck: (sha) => Promise.resolve({ sha }),
			expect: (r) => r.ok === true && r.reason.includes(PIN_A),
		},
		{
			name: "a new package commit under the previous label fails before any lookup",
			given: { packageJsonSpec: `github:getkimchi/kimchi-bridge#${PIN_B}`, bundleScript: PACKAGED },
			runCommitCheck: () => {
				throw new Error("a stale label must fail without resolving the commit")
			},
			expect: (r) =>
				r.ok === false && r.reason.includes("new VERSION") && r.reason.includes(PIN_A) && r.reason.includes(PIN_B),
		},
		{
			name: "a package label that names no commit fails",
			given: {
				packageJsonSpec: `github:getkimchi/kimchi-bridge#${PIN_A}`,
				bundleScript: "SOURCE=package\nVERSION=v0.1.0-rc.0\n",
			},
			runCommitCheck: (sha) => Promise.resolve({ sha }),
			expect: (r) => r.ok === false && r.reason.includes("VERSION_COMMIT"),
		},
		{
			name: "an installed package tree mismatch fails closed",
			given: {
				packageJsonSpec: `github:getkimchi/kimchi-bridge#${PIN_A}`,
				bundleScript: PACKAGED,
			},
			runCommitCheck: (sha) => Promise.resolve({ sha }),
			runTreeCheck: () =>
				Promise.resolve({ error: "installed bridge tree differs from pinned commit at src/ledger/store.ts" }),
			expect: (r) => r.ok === false && r.reason.includes("tree differs"),
		},
		{
			name: "a nonexistent package commit fails closed",
			given: {
				packageJsonSpec: `github:getkimchi/kimchi-bridge#${PIN_A}`,
				bundleScript: PACKAGED,
			},
			runCommitCheck: () => Promise.resolve({ sha: PIN_B }),
			expect: (r) => r.ok === false && r.reason.includes("resolved as a different commit"),
		},
		{
			name: "package commit network failure fails closed",
			given: {
				packageJsonSpec: `github:getkimchi/kimchi-bridge#${PIN_A}`,
				bundleScript: PACKAGED,
			},
			runCommitCheck: () => Promise.resolve({ error: "packagesource unreachable" }),
			expect: (r) => r.ok === false && r.reason.includes("packagesource unreachable"),
		},
		{
			name: "package commit lookup timeout fails closed",
			given: {
				packageJsonSpec: `github:getkimchi/kimchi-bridge#${PIN_A}`,
				bundleScript: PACKAGED,
			},
			runCommitCheck: (sha) =>
				resolvePackageCommit(sha, {
					timeoutMs: 5,
					fetchImpl: async (_url, options) =>
						new Promise((_resolve, reject) => {
							setTimeout(() => reject(options.signal.reason), 20)
						}),
				}),
			expect: (r) => r.ok === false && r.reason.includes("could not resolve pinned bridge commit"),
		},
		{
			name: "development link fails as not pinned",
			given: {
				packageJsonSpec: "link:../kimchi-bridge-k1pin",
				bundleScript: BUNDLED,
			},
			lsRemote: () => {
				throw new Error("must not hit the network for a link: spec")
			},
			expect: (r) => r.ok === false && r.reason.includes("development link, not pinned"),
		},
		{
			name: "file: spec fails as not pinned",
			given: { packageJsonSpec: "file:./vendor/bridge", bundleScript: BUNDLED },
			lsRemote: () => {
				throw new Error("must not hit the network for a file: spec")
			},
			expect: (r) => r.ok === false && r.reason.includes("development link, not pinned"),
		},
		{
			name: "network failure fails closed",
			given: {
				packageJsonSpec: `github:getkimchi/kimchi-bridge#${PIN_A}`,
				bundleScript: BUNDLED,
			},
			lsRemote: () => {
				throw new Error("network unreachable")
			},
			expect: (r) => r.ok === false && r.reason.includes("network unreachable"),
		},
		{
			name: "missing release tag fails",
			given: {
				packageJsonSpec: `github:getkimchi/kimchi-bridge#${PIN_A}`,
				bundleScript: BUNDLED,
			},
			lsRemote: () => "",
			expect: (r) => r.ok === false && r.reason.includes("not found"),
		},
		{
			name: "short sha pin fails",
			given: {
				packageJsonSpec: "github:getkimchi/kimchi-bridge#0123456",
				bundleScript: BUNDLED,
			},
			lsRemote: () => `${PIN_A}\trefs/tags/v0.1.0-rc.30^{}\n`,
			expect: (r) => r.ok === false && r.reason.includes("full 40-hex"),
		},
		{
			name: "registry spec fails as unsupported",
			given: { packageJsonSpec: "^0.1.0", bundleScript: BUNDLED },
			lsRemote: () => {
				throw new Error("must not hit the network for a registry spec")
			},
			expect: (r) => r.ok === false && r.reason.includes("unsupported"),
		},
		{
			name: "bundle script without VERSION fails",
			given: { packageJsonSpec: `github:getkimchi/kimchi-bridge#${PIN_A}`, bundleScript: "#!/bin/sh\n" },
			lsRemote: () => {
				throw new Error("must not hit the network without a bundled version")
			},
			expect: (r) => r.ok === false && r.reason.includes("no VERSION pin"),
		},
	]
	let failures = 0
	for (const fixture of fixtures) {
		const result = await evaluate({
			...fixture.given,
			runLsRemote: fixture.lsRemote,
			runCommitCheck: fixture.runCommitCheck,
			runTreeCheck: fixture.runTreeCheck,
		})
		if (!fixture.expect(result)) {
			failures++
			console.error(`check-bridge-pin --self-test: fixture "${fixture.name}" failed: ${JSON.stringify(result)}`)
		}
	}
	if (failures) {
		console.error(`check-bridge-pin --self-test: ${failures}/${fixtures.length} fixtures failed`)
		process.exit(1)
	}
	console.log(`check-bridge-pin --self-test: ${fixtures.length} fixtures OK`)
	if (!(await assertPackageTreeVerification())) process.exit(1)
	console.log("check-bridge-pin --self-test: installed tree hashes match the pinned blobs and reject tampering")
	if (!assertLsRemoteTimeoutFailsClosed()) process.exit(1)
	console.log("check-bridge-pin --self-test: ls-remote timeout fails closed within its bound")
	if (!assertGithubHeaders()) process.exit(1)
	console.log("check-bridge-pin --self-test: GitHub API calls send GITHUB_TOKEN only when set")
	return 0
}

/** GitHub API calls authenticate with GITHUB_TOKEN when set and stay anonymous otherwise. */
function assertGithubHeaders() {
	const authed = githubHeaders({ GITHUB_TOKEN: "t0k3n" })
	const anonymous = githubHeaders({})
	if (authed.Authorization !== "Bearer t0k3n" || "Authorization" in anonymous) {
		console.error(`check-bridge-pin --self-test: unexpected GitHub headers: ${JSON.stringify({ authed, anonymous })}`)
		return false
	}
	return true
}

/** Exercise the real local blob hashing and remote metadata comparison without network access. */
async function assertPackageTreeVerification() {
	const dir = mkdtempSync(join(tmpdir(), "check-bridge-pin-tree-"))
	try {
		mkdirSync(join(dir, "src"), { recursive: true })
		writeFileSync(join(dir, "src", "store.ts"), "export const pinned = true\n")
		const expected = localBlobSha(join(dir, "src", "store.ts"))
		const fetchImpl = async () => ({
			ok: true,
			json: async () => ({ truncated: false, tree: [{ type: "blob", path: "src/store.ts", sha: expected }] }),
		})
		const unchanged = await verifyPackageTree(PIN_A, dir, { fetchImpl })
		if (!unchanged.ok) {
			console.error(`check-bridge-pin --self-test: unchanged installed file was rejected: ${unchanged.error}`)
			return false
		}
		writeFileSync(join(dir, "src", "store.ts"), "export const pinned = false\n")
		const changed = await verifyPackageTree(PIN_A, dir, { fetchImpl })
		if (!changed.error?.includes("tree differs")) {
			console.error(`check-bridge-pin --self-test: changed installed file was accepted: ${JSON.stringify(changed)}`)
			return false
		}
		return true
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
}

/**
 * A stalled `git ls-remote` must be killed within the timeout and fail closed,
 * not hang the CI job: drive the real default lsRemote (not an injected stub)
 * against a fake git that never answers.
 */
function assertLsRemoteTimeoutFailsClosed() {
	const dir = mkdtempSync(join(tmpdir(), "check-bridge-pin-timeout-"))
	const fakeGit = join(dir, "git")
	writeFileSync(fakeGit, "#!/bin/sh\nsleep 30\n", { mode: 0o755 })
	const timeoutMs = 500
	const startedAt = Date.now()
	try {
		const result = resolveTagCommit("v0.1.0-rc.30", (ref) => lsRemote(ref, { git: fakeGit, timeoutMs }))
		const elapsed = Date.now() - startedAt
		if (result.ok || !result.error || !/could not resolve tag/.test(result.error)) {
			console.error(`check-bridge-pin --self-test: ls-remote timeout did not fail closed: ${JSON.stringify(result)}`)
			return false
		}
		if (elapsed >= 10_000) {
			console.error(`check-bridge-pin --self-test: ls-remote timeout took ${elapsed}ms, not bounded`)
			return false
		}
		return true
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
}

process.exit(await main())
