#!/usr/bin/env node
/**
 * Live upgrade checks: released kimchi vs a locally built candidate, against a real model and a
 * matrix of real MCP servers. See docs/pi-upgrade.md (“Live checks”).
 *
 *   node scripts/pi-upgrade/live/cli.ts all --release latest --candidate dist/bin/kimchi
 *
 * Steps: probe (deterministic MCP matrix), ab (scenario A/B), continuity (release → candidate
 * session resume), all. Output: <out>/live.json and <out>/live.md.
 */
import { execFileSync } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { parseArgs } from "node:util"
import { type SourceStamp, stampSource } from "../source.ts"
import { type AbVerdict, runAb } from "./ab.ts"
import { type ContinuityResult, runContinuity } from "./continuity.ts"
import { createLiveEnv, startHttpServers } from "./env.ts"
import { installServers } from "./mcp-matrix.ts"
import { compareProbes, type ProbeComparison, type ProbeOutcome, probeMatrix } from "./probe.ts"
import { renderLive } from "./render.ts"

const REPO = "getkimchi/kimchi"

export interface LiveReport {
	startedAt: string
	finishedAt?: string
	model: string
	release: { binary: string; version: string; archiveSha256?: string }
	candidate: { binary: string; version: string }
	/** The checkout the run was started from; absent in older reports. */
	source?: SourceStamp
	probe?: { release: ProbeOutcome[]; candidate: ProbeOutcome[]; comparison: ProbeComparison[] }
	ab?: { verdicts: AbVerdict[]; usage: { input: number; output: number } }
	continuity?: ContinuityResult
	gate?: { pass: boolean; reasons: string[] }
}

function latestReleaseTag(): string {
	const body = execFileSync(
		"curl",
		["-fsSL", "-H", "Accept: application/vnd.github+json", `https://api.github.com/repos/${REPO}/releases/latest`],
		{ encoding: "utf8" },
	)
	const parsed = JSON.parse(body) as { tag_name?: unknown }
	if (typeof parsed.tag_name !== "string" || !parsed.tag_name) throw new Error("latest release has no tag_name")
	return parsed.tag_name
}

/** Downloads a release binary and records its archive digest; remote releases are cached by tag. */
export function resolveRelease(spec: string, cacheDir: string): { binary: string; archiveSha256?: string } {
	if (existsSync(spec)) return { binary: resolve(spec) }
	const tag = spec === "latest" ? latestReleaseTag() : spec.startsWith("v") ? spec : `v${spec}`
	const dir = join(cacheDir, `release-${tag}`)
	const bin = join(dir, "bin", "kimchi")
	const tgz = join(dir, "kimchi.tar.gz")
	mkdirSync(dir, { recursive: true })
	const url = `https://github.com/${REPO}/releases/download/${tag}/kimchi_linux_amd64.tar.gz`
	if (!existsSync(bin) || !existsSync(tgz)) {
		execFileSync("curl", ["-fsSL", "-o", tgz, url], { stdio: "inherit" })
		execFileSync("tar", ["-xzf", tgz, "-C", dir], { stdio: "inherit" })
	}
	if (!existsSync(bin)) throw new Error(`release archive ${url} did not contain bin/kimchi`)
	return { binary: bin, archiveSha256: createHash("sha256").update(readFileSync(tgz)).digest("hex") }
}

function binaryVersion(bin: string): string {
	let version: string
	try {
		version = execFileSync(bin, ["--version"], {
			encoding: "utf8",
			env: { ...process.env, KIMCHI_NO_UPDATE_CHECK: "1" },
		}).trim()
	} catch {
		return "unknown"
	}
	// Local builds report 0.0.0; name the commit they were built from instead.
	if (version !== "0.0.0") return version
	try {
		return `dev@${execFileSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim()}`
	} catch {
		return "dev"
	}
}

export function gate(report: LiveReport): { pass: boolean; reasons: string[] } {
	const reasons: string[] = []
	for (const c of report.probe?.comparison ?? []) {
		if (c.gating && c.verdict === "regression") reasons.push(`MCP probe regression: ${c.server}`)
		if (c.gating && c.verdict === "drift") reasons.push(`MCP tool inventory/schema drift: ${c.server}`)
	}
	for (const v of report.ab?.verdicts ?? [])
		if (v.verdict === "regression") reasons.push(`scenario regression: ${v.scenario}`)
	for (const c of report.continuity?.checks ?? []) if (c.gating && !c.pass) reasons.push(`continuity: ${c.name}`)
	return { pass: reasons.length === 0, reasons }
}

async function main(): Promise<void> {
	const { values, positionals } = parseArgs({
		allowPositionals: true,
		options: {
			release: { type: "string", default: "latest" },
			candidate: { type: "string", default: "dist/bin/kimchi" },
			out: { type: "string" },
			cache: { type: "string" },
			attempts: { type: "string", default: "2" },
			concurrency: { type: "string", default: "3" },
			only: { type: "string" },
			model: { type: "string", default: "kimchi-dev/kimi-k3.1-pro" },
		},
	})
	const step = positionals[0] ?? "all"
	if (!["probe", "ab", "continuity", "all"].includes(step)) {
		console.error(
			"usage: node scripts/pi-upgrade/live/cli.ts <probe|ab|continuity|all> [--release latest|vX.Y.Z|<path>] [--candidate <path>] [--out <dir>]",
		)
		process.exit(2)
	}
	if (step !== "probe" && !process.env.KIMCHI_API_KEY && !process.env.API_KEY) {
		console.error("KIMCHI_API_KEY (or API_KEY) is required for model-driven steps")
		process.exit(2)
	}
	const outDir = resolve(values.out ?? `.kimchi/pi-upgrade/live-${new Date().toISOString().replace(/[:.]/g, "-")}`)
	const cacheDir = resolve(values.cache ?? ".kimchi/pi-upgrade/cache")
	mkdirSync(outDir, { recursive: true })
	const release = resolveRelease(values.release, cacheDir)
	const candidate = resolve(values.candidate)
	if (!existsSync(candidate)) throw new Error(`candidate binary not found: ${candidate} (run pnpm run build:binary)`)
	const installed = installServers(join(cacheDir, "mcp"))
	const ticketSecret = randomBytes(16).toString("hex")
	const reportPath = join(outDir, "live.json")
	// A single step adds to the report of the run it belongs to; `all` replaces it.
	const report: LiveReport =
		step !== "all" && existsSync(reportPath)
			? (JSON.parse(readFileSync(reportPath, "utf8")) as LiveReport)
			: {
					startedAt: new Date().toISOString(),
					model: values.model,
					release: { ...release, version: binaryVersion(release.binary) },
					candidate: { binary: candidate, version: binaryVersion(candidate) },
					source: stampSource(process.cwd()),
				}
	const save = () => {
		report.gate = gate(report)
		writeFileSync(reportPath, JSON.stringify(report, null, 2))
		writeFileSync(join(outDir, "live.md"), renderLive(report))
	}
	const http = await startHttpServers(installed, ticketSecret, join(outDir, "mcp-server-logs"))
	try {
		if (step === "probe" || step === "all") {
			const rEnv = createLiveEnv(join(outDir, "probe", "release"), installed, { ticketSecret })
			const cEnv = createLiveEnv(join(outDir, "probe", "candidate"), installed, { ticketSecret })
			const r = await probeMatrix(release.binary, rEnv)
			const c = await probeMatrix(candidate, cEnv)
			report.probe = { release: r, candidate: c, comparison: compareProbes(r, c) }
			save()
		}
		if (step === "ab" || step === "all") {
			const { runs, verdicts } = await runAb({
				release: release.binary,
				candidate,
				outDir,
				installed,
				ticketSecret,
				attempts: Number(values.attempts),
				concurrency: Number(values.concurrency),
				model: values.model,
				only: values.only?.split(","),
			})
			const usage = { input: 0, output: 0 }
			for (const run of runs)
				for (const a of run.attempts) {
					usage.input += a.usage.input
					usage.output += a.usage.output
				}
			writeFileSync(join(outDir, "ab-runs.json"), JSON.stringify(runs, null, 2))
			report.ab = { verdicts, usage }
			save()
		}
		if (step === "continuity" || step === "all") {
			report.continuity = await runContinuity({
				release: release.binary,
				candidate,
				outDir,
				installed,
				ticketSecret,
				model: values.model,
			})
			save()
		}
	} finally {
		http.stop()
	}
	report.finishedAt = new Date().toISOString()
	save()
	console.log(renderLive(report))
	process.exit(report.gate?.pass ? 0 : 1)
}

if (import.meta.main ?? process.argv[1] === import.meta.filename) {
	main().catch((err) => {
		console.error(err instanceof Error ? (err.stack ?? err.message) : err)
		process.exit(1)
	})
}
