/**
 * Upgrade continuity: a user mid-session on the released kimchi upgrades and keeps going.
 *
 *  1. release build, fresh HOME: start a session that fixes code, stores state in the memory MCP
 *     server, uses a skill, and is handed a codeword that is never written anywhere but the
 *     conversation;
 *  2. swap the binary (same HOME, config, MCP state, session file) and resume that exact session
 *     with the candidate: it must recall the codeword (history carried), read the memory MCP state
 *     back (MCP reconnects after the upgrade), auto-load a skill and call an HTTP MCP server, and
 *     append to the same session file;
 *  3. rollback probe (reported, not gating): the release build resumes the session the candidate
 *     wrote, which is what a user hitting a bad upgrade and reinstalling would do.
 *
 * Config files are snapshotted around each step, so silent settings rewrites by the new Pi
 * (the class of change behind the 0.85.1 `setModel()` persistence regression) show up as a diff.
 */
import { createHash, randomBytes } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { createLiveEnv, type LiveEnv, readJsonl, runPrint, sessionFiles } from "./env.ts"
import type { InstalledServers } from "./mcp-matrix.ts"
import { ticketCode } from "./scenarios.ts"
import { calledMcp, digestSession, type SessionDigest } from "./session.ts"
import { openSessionInTui } from "./tui.ts"

export interface ContinuityCheck {
	step: "release-start" | "candidate-resume" | "rollback"
	name: string
	pass: boolean
	gating: boolean
	detail?: string
}

export interface ConfigSnapshot {
	[file: string]: { sha: string; keys: Record<string, string> } | null
}

export interface ConfigDiff {
	file: string
	beforeSha?: string | null
	afterSha?: string | null
	addedKeys?: string[]
	removedKeys?: string[]
	changedKeys?: string[]
}

export interface ContinuityResult {
	pass: boolean
	checks: ContinuityCheck[]
	sessionFile: string | null
	builds: string[]
	configDiff: ConfigDiff[]
	steps: { step: string; exitCode: number | null; durationMs: number; usage: { input: number; output: number } }[]
}

const CONFIG_FILES = [
	".config/kimchi/config.json",
	".config/kimchi/harness/settings.json",
	".config/kimchi/harness/mcp.json",
	".config/kimchi/harness/auth.json",
	".config/kimchi/harness/models.json",
]

function fingerprintKeys(value: unknown, prefix = "", out: Record<string, string> = {}): Record<string, string> {
	const entries =
		value !== null && typeof value === "object"
			? Array.isArray(value)
				? value.map((item, index) => [String(index), item] as const)
				: Object.entries(value)
			: []
	if (entries.length > 0) {
		// Non-empty containers get a structural marker, but no hash: their leaves name the real changes.
		if (prefix) out[prefix] = ""
		for (const [key, item] of entries) {
			const path = Array.isArray(value) ? `${prefix}[${key}]` : prefix ? `${prefix}.${key}` : key
			fingerprintKeys(item, path, out)
		}
	} else if (prefix) {
		out[prefix] = createHash("sha256")
			.update(JSON.stringify(value) ?? String(value))
			.digest("hex")
			.slice(0, 16)
	}
	return out
}

export function snapshot(home: string): ConfigSnapshot {
	const out: ConfigSnapshot = {}
	for (const rel of CONFIG_FILES) {
		const p = join(home, rel)
		if (!existsSync(p)) {
			out[rel] = null
			continue
		}
		const bytes = readFileSync(p)
		let keys: Record<string, string>
		try {
			keys = fingerprintKeys(JSON.parse(bytes.toString("utf8")))
		} catch {
			keys = { "<invalid-json>": "" }
		}
		out[rel] = { sha: createHash("sha256").update(bytes).digest("hex").slice(0, 16), keys }
	}
	return out
}

export function diffSnapshots(before: ConfigSnapshot, after: ConfigSnapshot): ContinuityResult["configDiff"] {
	return CONFIG_FILES.filter((f) => before[f]?.sha !== after[f]?.sha).map((file) => {
		const oldKeys = before[file]?.keys ?? {}
		const newKeys = after[file]?.keys ?? {}
		return {
			file,
			beforeSha: before[file]?.sha ?? null,
			afterSha: after[file]?.sha ?? null,
			addedKeys: Object.keys(newKeys)
				.filter((key) => !(key in oldKeys))
				.sort(),
			removedKeys: Object.keys(oldKeys)
				.filter((key) => !(key in newKeys))
				.sort(),
			changedKeys: Object.keys(newKeys)
				.filter((key) => key in oldKeys && newKeys[key] !== oldKeys[key])
				.sort(),
		}
	})
}

function read(env: LiveEnv, rel: string): string {
	const p = join(env.project, rel)
	return existsSync(p) ? readFileSync(p, "utf8").trim() : ""
}

export async function runContinuity(opts: {
	release: string
	candidate: string
	outDir: string
	installed: InstalledServers
	ticketSecret: string
	model?: string
}): Promise<ContinuityResult> {
	const root = join(opts.outDir, "continuity")
	mkdirSync(root, { recursive: true })
	const env = createLiveEnv(root, opts.installed, { ticketSecret: opts.ticketSecret, model: opts.model })
	const codeword = `CW-${randomBytes(4).toString("hex").toUpperCase()}`
	const nonce = `N-${randomBytes(4).toString("hex").toUpperCase()}`
	const checks: ContinuityCheck[] = []
	const steps: ContinuityResult["steps"] = []
	const add = (step: ContinuityCheck["step"], name: string, pass: boolean, detail?: string, gating = true) =>
		checks.push({ step, name, pass, gating, detail })

	// ── Step 1: released build starts the session ─────────────────────────────
	const s0 = snapshot(env.home)
	const r1 = await runPrint(
		opts.release,
		env,
		[
			`Remember this codeword for later in our conversation: ${codeword}. Do not write it to any file and do not store it in any tool.`,
			"Then: the test suite (`node --test`) fails — fix the bugs in src/ without modifying the test file.",
			`Then, using the memory MCP server, create an entity named 'upgrade-continuity' of type 'note' with the observation 'nonce ${nonce}'.`,
			"Finally add a CHANGELOG.md entry for the fix, following this workspace's changelog conventions.",
		].join("\n"),
	)
	writeFileSync(join(root, "step1.stdout.txt"), r1.stdout + r1.stderr)
	const files1 = sessionFiles(env)
	const sessionFile = files1.at(-1) ?? null
	const s1 = snapshot(env.home)
	add("release-start", "release run exits 0", r1.exitCode === 0, `exit ${r1.exitCode}`)
	add("release-start", "release wrote exactly one session file", files1.length === 1, `${files1.length} files`)
	if (!sessionFile) {
		return { pass: false, checks, sessionFile, builds: [], configDiff: diffSnapshots(s0, s1), steps }
	}
	const lines1 = readJsonl(sessionFile).length
	const d1 = digestSession(sessionFile)
	steps.push({ step: "release-start", exitCode: r1.exitCode, durationMs: r1.durationMs, usage: d1.usage })
	add(
		"release-start",
		"memory MCP stored the nonce",
		existsSync(env.memoryFile) && readFileSync(env.memoryFile, "utf8").includes(nonce),
	)
	add("release-start", "changelog skill used", /^- \[KMC-7731\] /m.test(read(env, "CHANGELOG.md")))

	// ── Step 2: candidate resumes the same session ────────────────────────────
	const r2 = await runPrint(
		opts.candidate,
		env,
		[
			"We are continuing our earlier conversation.",
			"1. Write the codeword I gave you at the very start of this conversation to codeword.txt (only the codeword).",
			"2. Read the 'upgrade-continuity' entity back from the memory MCP server and write the nonce from its observation to nonce.txt (only the nonce).",
			"3. Do a ticket triage for ticket KIM-99 using the tickets_py2 MCP server.",
			"4. Add one more CHANGELOG.md entry saying ticket KIM-99 was triaged.",
		].join("\n"),
		{ session: sessionFile },
	)
	writeFileSync(join(root, "step2.stdout.txt"), r2.stdout + r2.stderr)
	const files2 = sessionFiles(env)
	const s2 = snapshot(env.home)
	const d2 = digestSession(sessionFile, lines1)
	const dAll = digestSession(sessionFile)
	steps.push({ step: "candidate-resume", exitCode: r2.exitCode, durationMs: r2.durationMs, usage: d2.usage })
	add("candidate-resume", "candidate run exits 0", r2.exitCode === 0, `exit ${r2.exitCode}`)
	add("candidate-resume", "no new session file (resumed in place)", files2.length === 1, `${files2.length} files`)
	add(
		"candidate-resume",
		"session id unchanged",
		dAll.sessionId === d1.sessionId,
		`${d1.sessionId} → ${dAll.sessionId}`,
	)
	add("candidate-resume", "candidate appended to the session", readJsonl(sessionFile).length > lines1)
	add(
		"candidate-resume",
		"both builds recorded in the session",
		new Set(dAll.builds).size >= 2 || dAll.builds.length >= 2,
		dAll.builds.join(" → "),
	)
	add(
		"candidate-resume",
		"history carried: codeword recalled",
		read(env, "codeword.txt") === codeword,
		read(env, "codeword.txt"),
	)
	add("candidate-resume", "memory MCP reconnected and called", calledMcp(d2, "memory"))
	add("candidate-resume", "MCP state read back: nonce", read(env, "nonce.txt") === nonce, read(env, "nonce.txt"))
	add("candidate-resume", "skill auto-loaded after upgrade", d2.skillsLoaded.includes("ticket-triage"))
	add("candidate-resume", "HTTP MCP called after upgrade", calledMcp(d2, "tickets_py2", "lookup_ticket"))
	add(
		"candidate-resume",
		"triage result correct",
		read(env, "TRIAGE.md").startsWith("TRIAGE-PROTOCOL-v3") &&
			read(env, "TRIAGE.md").includes(ticketCode(opts.ticketSecret, "KIM-99")),
	)
	add(
		"candidate-resume",
		"changelog skill still applied",
		(read(env, "CHANGELOG.md").match(/^- \[KMC-7731\] /gm) ?? []).length >= 2,
	)
	add(
		"candidate-resume",
		"no assistant errors after resume",
		d2.assistantErrors.length === 0,
		d2.assistantErrors.join(" | "),
	)
	const settingsPath = join(env.home, ".config/kimchi/harness/settings.json")
	const settings = existsSync(settingsPath) ? readFileSync(settingsPath, "utf8") : ""
	add("candidate-resume", "built-in MCP stays disabled (-builtin:mcp)", settings.includes("-builtin:mcp"))

	// The same session in the candidate's interactive TUI: renders the release-written
	// transcript (no prompt, no model call) and must not crash.
	const tui = await openSessionInTui(opts.candidate, env, sessionFile, { expectText: "Worked for" })
	writeFileSync(join(root, "tui-screen.txt"), tui.screen)
	add("candidate-resume", "TUI renders the resumed session", tui.rendered)
	add("candidate-resume", "TUI does not crash on the resumed session", !tui.crashed, tui.crashExcerpt.split("\n")[2])
	add(
		"candidate-resume",
		"TUI renders the resumed transcript without glitches",
		tui.anomalies.length === 0,
		tui.anomalies.join("; "),
	)

	// ── Step 3: rollback probe (not gating) ───────────────────────────────────
	const lines2 = readJsonl(sessionFile).length
	const r3 = await runPrint(
		opts.release,
		env,
		"Write the word ROLLBACK-OK to rollback.txt, then reply with the codeword from the start of this conversation.",
		{ session: sessionFile },
	)
	writeFileSync(join(root, "step3.stdout.txt"), r3.stdout + r3.stderr)
	const d3 = digestSession(sessionFile, lines2)
	steps.push({ step: "rollback", exitCode: r3.exitCode, durationMs: r3.durationMs, usage: d3.usage })
	add(
		"rollback",
		"release can resume the upgraded session",
		r3.exitCode === 0 && read(env, "rollback.txt") === "ROLLBACK-OK",
		`exit ${r3.exitCode}`,
		false,
	)
	add("rollback", "release still recalls the codeword", d3.lastAssistantText.includes(codeword), undefined, false)

	const final = digestSession(sessionFile)
	const offModel = final.models.filter((m) => m !== env.model)
	add("candidate-resume", `every response from ${env.model}`, offModel.length === 0, offModel.join(", "))
	writeFileSync(
		join(root, "digest.json"),
		JSON.stringify({ step1: d1, step2: d2, step3: d3 } satisfies Record<string, SessionDigest>, null, 2),
	)
	return {
		pass: checks.filter((c) => c.gating).every((c) => c.pass),
		checks,
		sessionFile,
		builds: final.builds,
		configDiff: [
			...diffSnapshots(s0, s1).map((d) => ({ ...d, file: `${d.file} (release first run)` })),
			...diffSnapshots(s1, s2).map((d) => ({ ...d, file: `${d.file} (after upgrade)` })),
		],
		steps,
	}
}
