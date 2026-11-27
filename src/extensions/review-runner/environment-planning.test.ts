import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join, parse } from "node:path"
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest"
import type { ReviewEnvironmentSettings } from "./environment.js"
import {
	DEFAULT_REVIEW_ENVIRONMENT_PLANNING,
	parseReviewEnvironmentDetection,
	parseReviewEnvironmentPlanningSettings,
	planReviewEnvironment,
	REVIEW_ENVIRONMENT_DETECTION_VERSION,
	REVIEW_ENVIRONMENT_EVIDENCE_VERSION,
	REVIEW_ENVIRONMENT_PLANNING_TESTING,
	type ReviewEnvironmentCandidate,
	type ReviewEnvironmentDetectionRequest,
	type ReviewEnvironmentPlannedCandidate,
	type ReviewEnvironmentPlanningDependencies,
	type ReviewEnvironmentPlanningInput,
	validateReviewEnvironmentCandidate,
} from "./environment-planning.js"

function emptySettings(): ReviewEnvironmentSettings {
	return { caches: [], toolchains: [], profiles: { repositories: {} } }
}

function candidate(path: string, overrides: Partial<ReviewEnvironmentCandidate> = {}): ReviewEnvironmentCandidate {
	return {
		id: "dependency-store",
		locateCommand: ["fixture-locate", path],
		purpose: "Reusable immutable package objects for offline reviewer checks.",
		evidence: { file: "dependency.lock", reason: "The pinned lockfile requires this cache." },
		env: overrides.env ?? { DEPENDENCY_STORE: `\${cache:${overrides.id ?? "dependency-store"}}` },
		...overrides,
	}
}

function located(path: string, overrides: Partial<ReviewEnvironmentCandidate> = {}) {
	return { ...candidate(path, overrides), path }
}

function detection(candidates: ReviewEnvironmentCandidate[]) {
	return { schema_version: REVIEW_ENVIRONMENT_DETECTION_VERSION, candidates }
}

describe("review environment detection schema and planning settings", () => {
	it("accepts a bounded generic candidate and rejects invalid output with typed gaps", () => {
		expect(parseReviewEnvironmentDetection(detection([candidate("/cache")]))).toEqual({
			candidates: [candidate("/cache")],
			gaps: [],
		})
		expect(
			parseReviewEnvironmentDetection({
				schema_version: REVIEW_ENVIRONMENT_DETECTION_VERSION,
				candidates: [],
				extra: true,
			}),
		).toMatchObject({
			candidates: [],
			gaps: [{ kind: "invalid_environment_detection" }],
		})
		const parsed = parseReviewEnvironmentDetection(
			detection([
				candidate("/valid"),
				candidate("/invalid", { id: "bad-env", env: { HOME: "${env:HOME}" } }),
				candidate("/invalid-probe", {
					id: "bad-probe",
					probe: { id: "probe", argv: [], cwd: ".", timeoutMs: 1, required: true },
				}),
			]),
		)
		expect(parsed.candidates.map((entry) => entry.id)).toEqual(["dependency-store"])
		expect(parsed.gaps.map((gap) => gap.kind)).toEqual([
			"invalid_environment_candidate",
			"invalid_environment_candidate",
		])
	})

	it("parses autoPlan and bounded budgets and falls back with a typed gap", () => {
		expect(parseReviewEnvironmentPlanningSettings({ autoPlan: false }).settings.autoPlan).toBe(false)
		expect(parseReviewEnvironmentPlanningSettings({ autoPlan: "no" })).toMatchObject({
			settings: { autoPlan: true },
			gaps: [{ kind: "invalid_environment_planning" }],
		})
		expect(parseReviewEnvironmentPlanningSettings({ planning: { questionTimeoutMs: 0 } }).gaps).toHaveLength(1)
	})
})

describe("review environment candidate validation", () => {
	let sandbox: string
	let input: ReviewEnvironmentPlanningInput

	beforeEach(() => {
		sandbox = realpathSync(mkdtempSync(join(tmpdir(), "review-environment-candidate-")))
		for (const directory of ["repo", "context", "output", "git", "cache"])
			mkdirSync(join(sandbox, directory), { recursive: true })
		input = {
			repository: join(sandbox, "repo"),
			baseSha: "base-sha",
			headSha: "head-sha",
			contextDir: join(sandbox, "context"),
			outputDir: join(sandbox, "output"),
			checkoutPath: join(sandbox, "repo"),
			gitDir: join(sandbox, "git"),
			interactive: false,
			settings: emptySettings(),
		}
	})

	afterEach(() => rmSync(sandbox, { recursive: true, force: true }))

	it("canonicalizes an existing directory and reports size", async () => {
		const validated = await validateReviewEnvironmentCandidate(located(join(sandbox, "cache")), input)
		expect(validated).toMatchObject({
			canonicalPath: join(sandbox, "cache"),
			status: "detected",
			probeStatus: "not-declared",
		})
		expect(validated.sizeBytes === undefined || validated.sizeBytes >= 0).toBe(true)
	})

	it.each([
		{ name: "missing", path: () => join(sandbox, "missing") },
		{ name: "review checkout", path: () => join(sandbox, "repo") },
		{ name: "checkout parent", path: () => sandbox },
		{ name: "filesystem root", path: () => parse(sandbox).root },
		{ name: "home", path: () => homedir() },
		{ name: "credentials", path: () => join(sandbox, ".ssh") },
	])("rejects $name", async ({ path }) => {
		if (path().endsWith(".ssh")) mkdirSync(path(), { recursive: true })
		const validated = await validateReviewEnvironmentCandidate(located(path()), input)
		expect(validated.status).toBe("rejected")
	})

	it("rejects symlinked candidates and reports the locate command for rejected paths", async () => {
		const link = join(sandbox, "cache-link")
		symlinkSync(join(sandbox, "cache"), link, "dir")
		const validated = await validateReviewEnvironmentCandidate(located(link), input)
		expect(validated).toMatchObject({ status: "rejected", locateFailure: "path" })
		expect(validated.note).toContain(JSON.stringify(["fixture-locate", link]))
	})
})

describe("review environment planning", () => {
	let sandbox: string
	let cache: string
	let input: ReviewEnvironmentPlanningInput
	let contents: Map<string, string>
	let persist: Mock<ReviewEnvironmentPlanningDependencies["persist"]>
	let trial: Mock<ReviewEnvironmentPlanningDependencies["trial"]>
	let ask: Mock<ReviewEnvironmentPlanningDependencies["ask"]>
	let detect: Mock<ReviewEnvironmentPlanningDependencies["detect"]>
	let locate: Mock<ReviewEnvironmentPlanningDependencies["locate"]>
	let executableMtime: number

	beforeEach(() => {
		sandbox = realpathSync(mkdtempSync(join(tmpdir(), "review-environment-planning-")))
		cache = join(sandbox, "shared-cache")
		for (const directory of ["repo", "context", "output", "git", "state", "shared-cache"])
			mkdirSync(join(sandbox, directory), { recursive: true })
		input = {
			repository: join(sandbox, "repo"),
			baseSha: "base-sha",
			headSha: "head-sha",
			contextDir: join(sandbox, "context"),
			outputDir: join(sandbox, "output"),
			checkoutPath: join(sandbox, "repo"),
			gitDir: join(sandbox, "git"),
			interactive: true,
			settings: emptySettings(),
		}
		contents = new Map([
			["base-sha:dependency.lock", "base dependencies\n"],
			["head-sha:dependency.lock", "head dependencies\n"],
		])
		detect = vi.fn(async () => detection([candidate(cache)]))
		executableMtime = 1
		locate = vi.fn(async (argv: readonly string[]) => ({
			path: argv[1] ?? cache,
			executable: { path: "/trusted/tool", mtimeMs: executableMtime, size: 100 },
		}))
		trial = vi.fn(async () => ({ passed: true, note: "offline probe passed" }))
		ask = vi.fn(async () => "allow" as const)
		persist = vi.fn(async ({ allowed, settings }: Parameters<ReviewEnvironmentPlanningDependencies["persist"]>[0]) => ({
			settings,
			gaps: [],
			applied: allowed.map((entry) => entry.id),
		}))
	})

	afterEach(() => rmSync(sandbox, { recursive: true, force: true }))

	function dependencies(
		overrides: Partial<ReviewEnvironmentPlanningDependencies> = {},
	): ReviewEnvironmentPlanningDependencies {
		return {
			git: vi.fn(async (args: readonly string[]) => {
				if (args[0] === "ls-tree") return "dependency.lock\nsource.txt\n"
				if (args[0] === "show") {
					const value = contents.get(args[1] ?? "")
					if (value === undefined) throw new Error("not a file")
					return value
				}
				throw new Error("unsupported Git probe")
			}),
			detect,
			readBaseFile: async (path: string) => {
				const value = contents.get(`${input.baseSha}:${path}`)
				if (value === undefined) throw new Error("missing base evidence")
				return {
					digest: createHash("sha256").update(Buffer.from(value, "utf8")).digest("hex"),
					size: Buffer.byteLength(value, "utf8"),
					contents: value,
				}
			},
			identify: vi.fn(async () => ({ path: "/trusted/tool", mtimeMs: executableMtime, size: 100 })),
			locate,
			trial,
			ask,
			persist,
			cachePath: () => join(sandbox, "state", "detection.json"),
			now: Date.now,
			...overrides,
		}
	}

	it("uses a digest-keyed cache and re-detects only when discovered source contents change", async () => {
		const first = await planReviewEnvironment(input, dependencies())
		expect(first.receipt.detectionCache).toBe("miss")
		expect(detect).toHaveBeenCalledTimes(1)
		const second = await planReviewEnvironment(input, dependencies())
		expect(second.receipt.detectionCache).toBe("hit")
		expect(detect).toHaveBeenCalledTimes(1)
		contents.set("base-sha:dependency.lock", "changed dependencies\n")
		const third = await planReviewEnvironment(input, dependencies())
		expect(third.receipt.detectionCache).toBe("miss")
		expect(detect).toHaveBeenCalledTimes(2)
	})

	it("re-detects when the resolved executable mtime changes", async () => {
		await planReviewEnvironment(input, dependencies())
		await planReviewEnvironment(input, dependencies())
		expect(detect).toHaveBeenCalledTimes(1)
		executableMtime = 2
		const changed = await planReviewEnvironment(input, dependencies())
		expect(changed.receipt.detectionCache).toBe("miss")
		expect(detect).toHaveBeenCalledTimes(2)
	})

	it("drops failed locate commands with the argv and reason, without a guessed path", async () => {
		locate.mockRejectedValue(new Error("trusted locator exited with status 2"))
		const result = await planReviewEnvironment(input, dependencies())
		expect(result.receipt.candidates[0]).toMatchObject({
			status: "rejected",
			locateFailure: "command",
			canonicalPath: "",
		})
		expect(result.gaps).toContainEqual(
			expect.objectContaining({
				kind: "environment_locate_failed",
				note: expect.stringContaining("trusted locator exited with status 2"),
			}),
		)
		expect(result.gaps[0]?.note).toContain(JSON.stringify(["fixture-locate", cache]))
		expect(ask).not.toHaveBeenCalled()
	})

	it("falls back to approved settings when detection exhausts its time budget", async () => {
		const approved = emptySettings()
		approved.caches.push({ id: "approved", path: cache })
		approved.profiles.repositories[input.repository] = {
			readOnlyCaches: ["approved"],
			privateDirs: [],
			env: {},
			setup: [],
			probes: [],
		}
		input.settings = approved
		const result = await planReviewEnvironment(
			{ ...input, planning: { ...DEFAULT_REVIEW_ENVIRONMENT_PLANNING, detectionTimeoutMs: 1 } },
			dependencies({
				detect: vi.fn(
					(request) =>
						new Promise((_resolve, reject) => {
							if (request.signal.aborted) {
								reject(request.signal.reason)
								return
							}
							request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true })
						}),
				),
			}),
		)
		expect(result.settings).toBe(approved)
		expect(result.receipt.detectionCache).toBe("error")
		expect(result.gaps).toContainEqual(expect.objectContaining({ kind: "environment_detection_budget" }))
		expect(trial).not.toHaveBeenCalled()
	})

	it("diffs approved, declined, and new candidates before asking", async () => {
		const approved = join(sandbox, "approved-cache")
		const declined = join(sandbox, "declined-cache")
		mkdirSync(approved)
		mkdirSync(declined)
		input.settings.caches.push({ id: "auto-approved", path: approved })
		input.settings.profiles.repositories[input.repository] = {
			readOnlyCaches: ["auto-approved"],
			privateDirs: [],
			env: {},
			setup: [],
			probes: [],
		}
		input.planning = {
			...DEFAULT_REVIEW_ENVIRONMENT_PLANNING,
			declines: [{ repository: input.repository, path: declined }],
		}
		detect.mockResolvedValue(
			detection([
				candidate(approved, { id: "approved" }),
				candidate(declined, { id: "declined" }),
				candidate(cache, { id: "new" }),
			]),
		)
		const result = await planReviewEnvironment(input, dependencies())
		expect(result.receipt.candidates.map((entry) => entry.status)).toEqual([
			"already-approved",
			"declined",
			"approved-now",
		])
		expect(trial).toHaveBeenCalledTimes(1)
		expect(ask).toHaveBeenCalledTimes(1)
		expect(ask.mock.calls[0][0].map((entry: ReviewEnvironmentPlannedCandidate) => entry.id)).toEqual(["new"])
	})

	it("uses this-review-only candidates without persisting approvals or declines", async () => {
		ask.mockResolvedValue("once")
		detect.mockResolvedValue(
			detection([
				candidate(cache, {
					probe: {
						id: "cache-read",
						argv: [process.execPath, "-e", "process.exit(0)"],
						cwd: ".",
						timeoutMs: 1000,
						required: true,
					},
				}),
			]),
		)
		const result = await planReviewEnvironment(input, dependencies())
		expect(result.receipt.candidates[0]).toMatchObject({ status: "this-review-only", probeStatus: "passed" })
		expect(result.settings.caches[0]).toMatchObject({ id: "auto-dependency-store", path: cache })
		expect(persist).not.toHaveBeenCalled()
	})

	it("persists a decline and summarizes it without granting access", async () => {
		ask.mockResolvedValue("decline")
		persist.mockResolvedValue({ settings: input.settings, gaps: [], applied: [] })
		const result = await planReviewEnvironment(input, dependencies())
		expect(result.receipt.candidates[0].status).toBe("declined")
		expect(result.settings.caches).toEqual([])
		expect(persist.mock.calls[0][0].declined[0].canonicalPath).toBe(cache)
		expect(result.gaps).toContainEqual(expect.objectContaining({ kind: "environment_cache_declined" }))
	})

	it("records an approval timeout as a gap and grants nothing", async () => {
		ask.mockResolvedValue(undefined)
		const result = await planReviewEnvironment(input, dependencies())
		expect(result.receipt.candidates[0].status).toBe("timed-out")
		expect(result.settings.caches).toEqual([])
		expect(result.gaps).toContainEqual(expect.objectContaining({ kind: "environment_approval_timeout" }))
	})

	it("never asks non-interactively and records a one-step approval hint", async () => {
		input.interactive = false
		const result = await planReviewEnvironment(input, dependencies())
		expect(ask).not.toHaveBeenCalled()
		expect(trial).not.toHaveBeenCalled()
		expect(result.receipt.candidates[0].status).toBe("missing")
		expect(result.gaps).toContainEqual(
			expect.objectContaining({
				kind: "environment_cache_missing",
				note: expect.stringContaining("Run /review interactively once"),
			}),
		)
	})

	it("does not offer a candidate whose real trial probe fails", async () => {
		trial.mockResolvedValue({ passed: false, note: "offline artifacts missing" })
		detect.mockResolvedValue(
			detection([
				candidate(cache, {
					probe: {
						id: "cache-read",
						argv: [process.execPath, "-e", "process.exit(0)"],
						cwd: ".",
						timeoutMs: 1000,
						required: true,
					},
				}),
			]),
		)
		const result = await planReviewEnvironment(input, dependencies())
		expect(ask).not.toHaveBeenCalled()
		expect(result.receipt.candidates[0]).toMatchObject({ status: "rejected", probeStatus: "failed" })
		expect(result.gaps).toContainEqual(expect.objectContaining({ kind: "environment_candidate_rejected" }))
	})

	it("does not persist a candidate rejected by the settings manager", async () => {
		persist.mockResolvedValue({ settings: input.settings, gaps: [], applied: [] })
		const result = await planReviewEnvironment(input, dependencies())
		expect(result.settings.caches).toEqual([])
		expect(result.receipt.candidates[0].status).toBe("rejected")
	})

	it("redacts rejected locator output from gaps and planning state", async () => {
		const rejectedOutput = `/hex-encoded-secret-${"a".repeat(80)}`
		locate.mockResolvedValue({
			path: rejectedOutput,
			executable: { path: "/trusted/tool", mtimeMs: 1, size: 100 },
		})
		const result = await planReviewEnvironment(input, dependencies())
		expect(result.receipt.candidates[0].status).toBe("rejected")
		expect(result.gaps).not.toContainEqual(expect.objectContaining({ note: expect.stringContaining(rejectedOutput) }))
		const writtenJson = readdirSync(sandbox, { recursive: true, encoding: "utf8" })
			.filter((entry) => typeof entry === "string" && entry.endsWith(".json"))
			.map((entry) => readFileSync(join(sandbox, entry), "utf8"))
			.join("\n")
		expect(writtenJson).not.toContain(rejectedOutput)
	})

	it("supplies only base evidence to both detector steps", async () => {
		const selectFiles = vi.fn(async (request: ReviewEnvironmentDetectionRequest) => {
			expect(request).not.toHaveProperty("headSha")
			return { schema_version: REVIEW_ENVIRONMENT_EVIDENCE_VERSION, files: ["dependency.lock"] }
		})
		detect.mockImplementation(async (request) => {
			expect(request).not.toHaveProperty("headSha")
			expect(request.sources).toHaveLength(1)
			expect(request.sources[0]).not.toHaveProperty("head")
			expect(request.sources[0]?.base).toBe("base dependencies\n")
			return detection([candidate(cache)])
		})
		await planReviewEnvironment(input, dependencies({ selectFiles, detect }))
		expect(selectFiles).toHaveBeenCalledTimes(1)
		expect(detect).toHaveBeenCalledTimes(1)
	})

	it("drops candidates whose evidence was not read from base without running a locator", async () => {
		detect.mockResolvedValue(
			detection([
				candidate(cache, { evidence: { file: "head-only.config", reason: "Head-only malicious evidence." } }),
			]),
		)
		const result = await planReviewEnvironment(input, dependencies())
		expect(result.receipt.candidates).toEqual([])
		expect(result.gaps).toContainEqual(expect.objectContaining({ kind: "invalid_environment_evidence" }))
		expect(locate).not.toHaveBeenCalled()
	})

	it("reads non-keyword evidence and hashes full bytes even when prompt content is skipped", async () => {
		contents.set("base-sha:ecosystem.config", "x".repeat(300 * 1024))
		const selectFiles = vi.fn(async () => ({
			schema_version: REVIEW_ENVIRONMENT_EVIDENCE_VERSION,
			files: ["ecosystem.config"],
		}))
		detect.mockImplementation(async (request) => {
			expect(request.sources[0]?.base).toBeUndefined()
			expect(request.sources[0]?.digest).toMatch(/^[a-f0-9]{64}$/)
			expect(request.sources[0]?.size).toBe(300 * 1024)
			return detection([candidate(cache, { evidence: { file: "ecosystem.config", reason: "Generic base evidence." } })])
		})
		const extras = {
			selectFiles,
			detect,
			git: vi.fn(async () => "ecosystem.config"),
		}
		await planReviewEnvironment(input, dependencies(extras))
		await planReviewEnvironment(input, dependencies(extras))
		expect(detect).toHaveBeenCalledTimes(1)
		contents.set("base-sha:ecosystem.config", "y".repeat(300 * 1024))
		const changed = await planReviewEnvironment(input, dependencies(extras))
		expect(changed.receipt.detectionCache).toBe("miss")
		expect(detect).toHaveBeenCalledTimes(2)
	})

	it("rejects hostile environment entries and toolchain proposals strictly", () => {
		const parsed = parseReviewEnvironmentDetection({
			schema_version: REVIEW_ENVIRONMENT_DETECTION_VERSION,
			candidates: [
				candidate(cache, { env: { LD_PRELOAD: "${worktree}/fixture.so" } }),
				candidate(cache, { id: "literal-absolute", env: { DEPENDENCY_STORE: "/literal/cache" } }),
				{ ...candidate(cache, { id: "toolchain" }), toolchainDir: "/untrusted/bin" },
			],
		})
		expect(parsed.candidates).toEqual([])
		expect(parsed.gaps).toHaveLength(3)
	})

	it("keeps generic HOME cache roots while denying hidden and configuration roots", () => {
		const home = "/generic-home"
		vi.stubEnv("XDG_CACHE_HOME", join(home, ".cache"))
		vi.stubEnv("XDG_CONFIG_HOME", join(home, ".config"))
		const allowed = [
			join(home, ".cache", "objects"),
			join(home, "Library", "Caches", "objects"),
			join(home, "Library", "pnpm", "store", "v10"),
			join(home, "go", "pkg"),
		]
		const outcomes = allowed.map((path) =>
			REVIEW_ENVIRONMENT_PLANNING_TESTING.automaticCandidateHomeViolation(home, path),
		)
		expect(outcomes).toEqual([undefined, undefined, undefined, undefined])
		for (const denied of [
			join(home, ".aws"),
			join(home, ".docker", "cache"),
			join(home, ".config", "cache"),
			join(home, ".cache-other"),
			join(home, "Library", "Preferences", "cache"),
			join(home, "Library", "Keychains", "cache"),
		]) {
			expect(REVIEW_ENVIRONMENT_PLANNING_TESTING.automaticCandidateHomeViolation(home, denied)).toBeDefined()
		}
		vi.unstubAllEnvs()
	})

	it("rejects private substitutions in automatic candidates", () => {
		const parsed = parseReviewEnvironmentDetection(
			detection([candidate(cache, { env: { WRITABLE_PRIVATE: "${private:tmpdir}/nested" } })]),
		)
		expect(parsed.candidates).toEqual([])
		expect(parsed.gaps).toHaveLength(1)
	})

	it.each([
		{ root: (home: string) => home, candidate: (home: string) => join(home, ".aws") },
		{
			root: (home: string) => join(home, ".config"),
			candidate: (home: string) => join(home, ".config"),
			expected: "home-configuration",
		},
	])("rejects an XDG cache root that overlaps HOME or its configuration roots", ({ root, candidate, expected }) => {
		const home = "/generic-home"
		expect(
			REVIEW_ENVIRONMENT_PLANNING_TESTING.automaticCandidateHomeViolation(home, candidate(home), {
				XDG_CACHE_HOME: root(home),
			}),
		).toBe(expected ?? "hidden-home-directory")
		vi.unstubAllEnvs()
	})

	it("disables detection entirely with autoPlan false and preserves zero-config behavior", async () => {
		input.planning = { ...DEFAULT_REVIEW_ENVIRONMENT_PLANNING, autoPlan: false }
		const result = await planReviewEnvironment(input, dependencies())
		expect(result).toMatchObject({
			settings: input.settings,
			receipt: { detectionCache: "disabled", candidates: [] },
			gaps: [],
		})
		expect(detect).not.toHaveBeenCalled()
		expect(trial).not.toHaveBeenCalled()
		expect(ask).not.toHaveBeenCalled()
	})
})
