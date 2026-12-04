/**
 * Mechanical part of a Pi upgrade: move the version pins and rebase every Pi patch onto the
 * target's pristine package.
 *
 * For each `patches/@earendil-works__<pkg>@<baseline>.patch`:
 *  1. unpack the target package into a scratch git repo and commit it as the pristine base;
 *  2. apply the patch file by file — `git apply` (exact context) first, `patch --fuzz=3` next, so
 *     context drift is absorbed and only true conflicts are left as `.rej` files;
 *  3. regenerate the patch with `git diff` against the pristine base, keep the maintenance header
 *     (Changes / Tracking / Removal), and write it under the target version.
 *
 * Conflicts are not resolved here. They are listed in bump.json and their `.rej` files kept in the
 * work dir: resolving them is the AI/coding step, followed by `scripts/commit-pi-patch.js`.
 */
import { execFileSync, spawnSync } from "node:child_process"
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { parse } from "yaml"

/** Pi packages pinned in lockstep. `patched` ones carry a patches/ file. */
export const PI_PACKAGES = [
	{ name: "@earendil-works/pi-coding-agent", patched: true },
	{ name: "@earendil-works/pi-tui", patched: true },
	{ name: "@earendil-works/pi-ai", patched: true },
	{ name: "@earendil-works/pi-codemode", patched: false },
] as const

export const patchFileName = (pkg: string, version: string) => `${pkg.replace("/", "__")}@${version}.patch`

export interface FileResult {
	file: string
	hunks: number
	result: "exact" | "fuzz" | "conflict" | "missing-file"
	rejectedHunks: number
}

export interface PatchRebase {
	pkg: string
	from: string
	to: string
	files: FileResult[]
	/** Patch written for the target (also when it has conflicts: the resolvable part). */
	written: string | null
	conflicts: number
	/** Work dir with the partially patched target package and `.rej` files. */
	workDir: string
}

export interface BumpResult {
	baseline: string
	target: string
	packageJson: Record<string, { from: string; to: string }>
	patches: PatchRebase[]
	clean: boolean
}

function sh(cmd: string, args: string[], cwd: string, input?: string): { ok: boolean; stdout: string } {
	const r = spawnSync(cmd, args, {
		cwd,
		input,
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
		env: { ...process.env, GIT_CEILING_DIRECTORIES: dirname(cwd) },
	})
	if (r.error) throw new Error(`failed to run ${cmd}: ${r.error.message}`, { cause: r.error })
	return { ok: r.status === 0, stdout: r.stdout ?? "" }
}

/** `npm pack` + extract into `<cacheDir>/<pkg>@<version>/package` (cached). */
export function unpackPackage(name: string, version: string, cacheDir: string): string {
	const dir = join(cacheDir, `${name.replace("/", "__")}@${version}`)
	const pkgDir = join(dir, "package")
	if (existsSync(join(pkgDir, "package.json"))) return pkgDir
	mkdirSync(dir, { recursive: true })
	const tgz = execFileSync("npm", ["pack", `${name}@${version}`, "--silent", "--pack-destination", dir], {
		encoding: "utf8",
	})
		.trim()
		.split("\n")
		.at(-1) as string
	execFileSync("tar", ["-xzf", join(dir, tgz), "-C", dir])
	return pkgDir
}

/** Splits a pnpm patch into its maintenance header and per-file sections. */
export function splitPatch(text: string): { header: string; sections: { file: string; text: string }[] } {
	const first = text.search(/^diff --git /m)
	const header = first < 0 ? text : text.slice(0, first)
	const sections: { file: string; text: string }[] = []
	if (first >= 0) {
		for (const section of text.slice(first).split(/^(?=diff --git )/m)) {
			const file = /^\+\+\+ b\/(.+)$/m.exec(section)?.[1] ?? /^diff --git a\/(\S+)/.exec(section)?.[1] ?? "?"
			sections.push({ file, text: section.endsWith("\n") ? section : `${section}\n` })
		}
	}
	return { header, sections }
}

const countHunks = (section: string) => (section.match(/^@@ /gm) ?? []).length

function listFiles(dir: string, base = dir): string[] {
	const out: string[] = []
	for (const name of readdirSync(dir)) {
		if (name === ".git") continue
		const p = join(dir, name)
		if (statSync(p).isDirectory()) out.push(...listFiles(p, base))
		else out.push(relative(base, p))
	}
	return out
}

export function rebasePatch(opts: {
	patchText: string
	pkg: string
	from: string
	to: string
	pristineDir: string
	workDir: string
}): { rebase: Omit<PatchRebase, "written">; newPatch: string } {
	const { patchText, pristineDir, workDir } = opts
	rmSync(workDir, { recursive: true, force: true })
	cpSync(pristineDir, workDir, { recursive: true })
	// npm dist files often lack a final newline while stored patches assume one (pnpm's patcher
	// tolerates it, git does not): normalise before committing the base.
	for (const f of listFiles(workDir)) {
		const p = join(workDir, f)
		if (!f.endsWith(".js") && !f.endsWith(".ts") && !f.endsWith(".json") && !f.endsWith(".md")) continue
		const c = readFileSync(p, "utf8")
		if (c.length > 0 && !c.endsWith("\n")) writeFileSync(p, `${c}\n`)
	}
	sh("git", ["init", "-q"], workDir)
	sh("git", ["-c", "core.autocrlf=false", "add", "-A"], workDir)
	sh(
		"git",
		["-c", "user.name=pi-upgrade", "-c", "user.email=pi-upgrade@localhost", "commit", "-qm", "pristine"],
		workDir,
	)

	const { header, sections } = splitPatch(patchText)
	const files: FileResult[] = []
	for (const s of sections) {
		const hunks = countHunks(s.text)
		const isNew = /^new file mode/m.test(s.text)
		if (!isNew && !existsSync(join(workDir, s.file))) {
			files.push({ file: s.file, hunks, result: "missing-file", rejectedHunks: hunks })
			writeFileSync(join(workDir, `${s.file.replace(/\//g, "__")}.missing.patch`), s.text)
			continue
		}
		if (sh("git", ["apply", "-p1", "--whitespace=nowarn", "-"], workDir, s.text).ok) {
			files.push({ file: s.file, hunks, result: "exact", rejectedHunks: 0 })
			continue
		}
		const rej = join(workDir, `${s.file}.rej`)
		const r = sh(
			"patch",
			["-p1", "--forward", "--batch", "--fuzz=3", "--no-backup-if-mismatch", "-r", rej],
			workDir,
			s.text,
		)
		if (r.ok) {
			files.push({ file: s.file, hunks, result: "fuzz", rejectedHunks: 0 })
			continue
		}
		const rejected = existsSync(rej) ? countHunks(readFileSync(rej, "utf8")) : hunks
		files.push({ file: s.file, hunks, result: "conflict", rejectedHunks: rejected })
	}
	// Regenerate from the pristine base; never include reject/orig leftovers.
	sh("git", ["add", "-A", "--", ".", ":!**/*.rej", ":!**/*.orig", ":!*.missing.patch"], workDir)
	const diff = sh(
		"git",
		["diff", "--cached", "--no-color", "--no-ext-diff", "--src-prefix=a/", "--dst-prefix=b/"],
		workDir,
	).stdout
	return {
		rebase: {
			pkg: opts.pkg,
			from: opts.from,
			to: opts.to,
			files,
			conflicts: files.reduce((n, f) => n + f.rejectedHunks, 0),
			workDir,
		},
		newPatch: diff.trim() ? `${header}${diff}` : "",
	}
}

type ManifestPackage = Record<string, Record<string, string> | undefined>
type WorkspaceManifest = { patchedDependencies?: Record<string, string> }
const DEPENDENCY_SECTIONS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]

function assertManifestBaseline(repoRoot: string, baseline: string): void {
	const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as ManifestPackage
	const pinDrift: string[] = []
	for (const section of DEPENDENCY_SECTIONS) {
		for (const { name } of PI_PACKAGES) {
			const version = pkg[section]?.[name]
			if (version !== undefined && version !== baseline) pinDrift.push(`${section}.${name}@${version}`)
		}
	}
	if (pinDrift.length > 0)
		throw new Error(`package.json pins do not match baseline ${baseline}: ${pinDrift.join(", ")}`)

	const ws = parse(readFileSync(join(repoRoot, "pnpm-workspace.yaml"), "utf8")) as WorkspaceManifest
	const patches = ws.patchedDependencies ?? {}
	const wsDrift: string[] = []
	for (const { name, patched } of PI_PACKAGES) {
		if (!patched) continue
		for (const key of Object.keys(patches))
			if (key.startsWith(`${name}@`) && key !== `${name}@${baseline}`) wsDrift.push(key)
	}
	if (wsDrift.length > 0)
		throw new Error(`patchedDependencies pins do not match baseline ${baseline}: ${wsDrift.join(", ")}`)
}

/** Rewrites version pins, validates the parsed result, then commits both manifests to disk. */
export function bumpManifests(repoRoot: string, baseline: string, target: string): BumpResult["packageJson"] {
	assertManifestBaseline(repoRoot, baseline)
	const pkgPath = join(repoRoot, "package.json")
	let pkgText = readFileSync(pkgPath, "utf8")
	const originalPkg = JSON.parse(pkgText) as ManifestPackage

	const changes: BumpResult["packageJson"] = {}
	for (const { name } of PI_PACKAGES) {
		const re = new RegExp(`("${name.replace("/", "\\/")}"\\s*:\\s*")${baseline.replace(/\./g, "\\.")}"`, "g")
		if (re.test(pkgText)) {
			pkgText = pkgText.replace(re, `$1${target}"`)
			changes[name] = { from: baseline, to: target }
		}
	}
	const rewrittenPkg = JSON.parse(pkgText) as ManifestPackage
	for (const section of DEPENDENCY_SECTIONS) {
		for (const { name } of PI_PACKAGES) {
			if (originalPkg[section]?.[name] !== undefined && rewrittenPkg[section]?.[name] !== target)
				throw new Error(`package.json did not move ${section}.${name} from ${baseline} to ${target}`)
		}
	}

	const wsPath = join(repoRoot, "pnpm-workspace.yaml")
	let ws = readFileSync(wsPath, "utf8")
	const originalWs = parse(ws) as WorkspaceManifest
	const originalPatches = originalWs.patchedDependencies ?? {}
	for (const { name, patched } of PI_PACKAGES) {
		if (!patched) continue
		ws = ws.replace(
			`"${name}@${baseline}": patches/${patchFileName(name, baseline)}`,
			`"${name}@${target}": patches/${patchFileName(name, target)}`,
		)
	}

	const rewrittenPatches = (parse(ws) as WorkspaceManifest).patchedDependencies ?? {}
	const patchProblems: string[] = []
	for (const key of Object.keys(originalPatches)) {
		const entry = PI_PACKAGES.find(({ name, patched }) => patched && key === `${name}@${baseline}`)
		if (!entry) continue
		const targetKey = `${entry.name}@${target}`
		const targetRef = `patches/${patchFileName(entry.name, target)}`
		if (rewrittenPatches[targetKey] !== targetRef) {
			patchProblems.push(`patchedDependencies did not move ${key} to ${targetKey}`)
		} else if (!existsSync(join(repoRoot, targetRef))) {
			patchProblems.push(`${targetRef} does not exist`)
		}
	}
	if (patchProblems.length > 0) throw new Error(patchProblems.join("; "))

	writeFileSync(pkgPath, pkgText)
	writeFileSync(wsPath, ws)
	return changes
}

/**
 * A rebase work dir is unresolved while these remain: rejected hunks (`.rej`) and whole-patch
 * sections whose target file no longer exists (`.missing.patch`). Shared with the pi-upgrade
 * workflow's leftover counting so the two cannot drift.
 */
export function isUnresolvedLeftover(name: string): boolean {
	return name.endsWith(".rej") || name.endsWith(".missing.patch")
}

/**
 * After conflicts were resolved by hand in a rebase work dir, rebuilds the target patch from it,
 * keeping the maintenance header. Refuses while `.rej` / `.missing.patch` leftovers remain.
 */
export function regeneratePatch(workDir: string, patchPath: string): { files: number } {
	const leftovers = listFiles(workDir).filter(isUnresolvedLeftover)
	if (leftovers.length > 0) throw new Error(`unresolved in ${workDir}: ${leftovers.join(", ")}`)
	const header = existsSync(patchPath) ? splitPatch(readFileSync(patchPath, "utf8")).header : ""
	sh("git", ["add", "-A", "--", ".", ":!**/*.orig"], workDir)
	const diff = sh(
		"git",
		["diff", "--cached", "--no-color", "--no-ext-diff", "--src-prefix=a/", "--dst-prefix=b/"],
		workDir,
	).stdout
	writeFileSync(patchPath, `${header}${diff}`)
	return { files: splitPatch(diff).sections.length }
}

export function readPinnedPi(repoRoot: string): string {
	const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"))
	const v = pkg.dependencies?.["@earendil-works/pi-coding-agent"]
	if (!v) throw new Error("package.json does not pin @earendil-works/pi-coding-agent")
	return String(v).replace(/^[^\d]*/, "")
}

export function runBump(opts: { repoRoot: string; target: string; outDir: string; cacheDir: string }): BumpResult {
	const baseline = readPinnedPi(opts.repoRoot)
	if (baseline === opts.target) throw new Error(`already on ${opts.target}`)
	assertManifestBaseline(opts.repoRoot, baseline)
	const pending: {
		rebase: Omit<PatchRebase, "written">
		oldPath: string
		newPath: string
		newPatch: string
	}[] = []
	for (const { name, patched } of PI_PACKAGES) {
		if (!patched) continue
		const oldPath = join(opts.repoRoot, "patches", patchFileName(name, baseline))
		if (!existsSync(oldPath)) continue
		const pristine = unpackPackage(name, opts.target, opts.cacheDir)
		const workDir = join(opts.outDir, "rebase", name.replace("/", "__"))
		const { rebase, newPatch } = rebasePatch({
			patchText: readFileSync(oldPath, "utf8"),
			pkg: name,
			from: baseline,
			to: opts.target,
			pristineDir: pristine,
			workDir,
		})
		pending.push({
			rebase,
			oldPath,
			newPath: join(opts.repoRoot, "patches", patchFileName(name, opts.target)),
			newPatch,
		})
	}
	const patches = pending.map(({ rebase, newPath, newPatch }) => ({
		...rebase,
		written: newPatch ? relative(opts.repoRoot, newPath) : null,
	}))
	const result: BumpResult = {
		baseline,
		target: opts.target,
		packageJson: {},
		patches,
		clean: patches.every((p) => p.conflicts === 0 && p.written !== null),
	}
	mkdirSync(opts.outDir, { recursive: true })
	const empty = pending.filter((p) => !p.newPatch)
	if (empty.length > 0) {
		writeFileSync(join(opts.outDir, "bump.json"), JSON.stringify(result, null, 2))
		throw new Error(
			`no patch content generated for ${empty.map((p) => p.rebase.pkg).join(", ")}; patches and manifests left unchanged`,
		)
	}
	for (const p of pending) {
		writeFileSync(p.newPath, p.newPatch)
		rmSync(p.oldPath)
	}
	result.packageJson = bumpManifests(opts.repoRoot, baseline, opts.target)
	writeFileSync(join(opts.outDir, "bump.json"), JSON.stringify(result, null, 2))
	return result
}
