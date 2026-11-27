import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { SettingsManager } from "@earendil-works/pi-coding-agent"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import {
	type ReviewEnvironmentPlannedCandidate,
	type ReviewEnvironmentSettings,
	reviewEnvironmentWithCandidates,
} from "../review-runner/index.js"
import { persistReviewEnvironmentApproval } from "./environment-approval.js"

function emptySettings(): ReviewEnvironmentSettings {
	return { caches: [], toolchains: [], profiles: { repositories: {} } }
}

function candidate(path: string, id = "store"): ReviewEnvironmentPlannedCandidate {
	return {
		id,
		locateCommand: ["fixture-locate", "--print-store"],
		resolvedExecutable: { path: "/trusted/tool", mtimeMs: 1, size: 1 },
		purpose: "Offline immutable dependency objects.",
		evidence: { file: "dependency.lock", reason: "Pinned dependency graph." },
		env: { DEPENDENCY_STORE: "${cache:store}" },
		canonicalPath: path,
		probeStatus: "not-declared",
		status: "detected",
	}
}

describe("review environment approval persistence", () => {
	let sandbox: string
	let cwd: string
	let agentDir: string
	let repository: string
	let cache: string
	let projectPath: string

	beforeEach(() => {
		sandbox = realpathSync(mkdtempSync(join(tmpdir(), "review-environment-approval-")))
		cwd = join(sandbox, "cwd")
		agentDir = join(sandbox, "agent")
		repository = join(sandbox, "repository")
		cache = join(sandbox, "cache")
		projectPath = join(cwd, ".pi", "settings.json")
		for (const path of [agentDir, repository, cache, join(cwd, ".pi")]) mkdirSync(path, { recursive: true })
		writeFileSync(
			join(agentDir, "settings.json"),
			`${JSON.stringify({ theme: "custom-theme", review: { checks: [{ id: "hand-written", kind: "test", command: "true" }] } }, null, 2)}\n`,
		)
		writeFileSync(
			projectPath,
			`${JSON.stringify({ review: { checks: [{ id: "project-only", kind: "test", command: "true" }] } }, null, 2)}\n`,
		)
	})

	afterEach(() => rmSync(sandbox, { recursive: true, force: true }))

	it("writes only user-global managed entries and preserves unrelated settings and the project file", async () => {
		const beforeProject = readFileSync(projectPath, "utf8")
		const manager = SettingsManager.create(cwd, agentDir, { projectTrusted: true })
		const result = await persistReviewEnvironmentApproval(
			manager,
			{
				repository,
				allowed: [candidate(cache)],
				declined: [],
				settings: emptySettings(),
			},
			join(agentDir, "settings.json"),
		)
		expect(result.applied).toEqual(["store"])
		const global = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8")) as Record<string, unknown>
		expect(global.theme).toBe("custom-theme")
		expect(global.review).toMatchObject({
			checks: [{ id: "hand-written" }],
			environment: {
				caches: [{ id: "auto-store", path: cache }],
				managedRepositories: [repository],
				profiles: {
					repositories: {
						[repository]: { readOnlyCaches: ["auto-store"], env: { DEPENDENCY_STORE: "${cache:auto-store}" } },
					},
				},
			},
		})
		expect(readFileSync(projectPath, "utf8")).toBe(beforeProject)
		const reread = SettingsManager.create(cwd, agentDir, {
			projectTrusted: true,
		}).getGlobalSettings() as unknown as Record<string, unknown>
		expect(JSON.stringify(reread)).toContain("auto-store")
	})

	it("records declines globally without granting a cache or touching project settings", async () => {
		const beforeProject = readFileSync(projectPath, "utf8")
		const manager = SettingsManager.create(cwd, agentDir, { projectTrusted: true })
		const result = await persistReviewEnvironmentApproval(
			manager,
			{
				repository,
				allowed: [],
				declined: [candidate(cache)],
				settings: emptySettings(),
			},
			join(agentDir, "settings.json"),
		)
		expect(result.applied).toEqual([])
		const global = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8"))
		expect(global.review.environment.declines).toEqual([{ repository, path: cache }])
		expect(global.review.environment.caches).toBeUndefined()
		expect(readFileSync(projectPath, "utf8")).toBe(beforeProject)
	})

	it("keeps a conflicting hand-written repository profile untouched and does not enable the candidate", async () => {
		const manager = SettingsManager.create(cwd, agentDir, { projectTrusted: true })
		const before = readFileSync(join(agentDir, "settings.json"), "utf8")
		const handWritten = {
			readOnlyCaches: [],
			privateDirs: [],
			env: { HAND_WRITTEN: "keep" },
			setup: [],
			probes: [],
		}
		const settings = emptySettings()
		settings.profiles.repositories[repository] = handWritten
		const settingsWriter = manager as unknown as {
			globalSettings: unknown
			markModified(field: string, nestedKey?: string): void
			save(): void
		}
		const current = manager.getGlobalSettings() as unknown as Record<string, unknown>
		settingsWriter.globalSettings = {
			...current,
			review: {
				...(current.review as Record<string, unknown>),
				environment: { profiles: { repositories: { [repository]: handWritten } } },
			},
		}
		settingsWriter.markModified("review", "environment")
		settingsWriter.save()
		await manager.flush()
		const written = readFileSync(join(agentDir, "settings.json"), "utf8")
		expect(written).not.toBe(before)
		const result = await persistReviewEnvironmentApproval(
			manager,
			{
				repository,
				allowed: [candidate(cache)],
				declined: [],
				settings,
			},
			join(agentDir, "settings.json"),
		)
		expect(result.applied).toEqual([])
		expect(result.gaps).toContainEqual(expect.objectContaining({ kind: "environment_settings_conflict" }))
		expect(readFileSync(join(agentDir, "settings.json"), "utf8")).toBe(written)
	})

	it("preserves invalid hand-written catalog shapes instead of replacing them", async () => {
		const globalPath = join(agentDir, "settings.json")
		const seeded = JSON.parse(readFileSync(globalPath, "utf8"))
		seeded.review.environment = { caches: "preserve-this-hand-written-shape" }
		writeFileSync(globalPath, `${JSON.stringify(seeded, null, 2)}\n`)
		const before = readFileSync(globalPath, "utf8")
		const manager = SettingsManager.create(cwd, agentDir, { projectTrusted: true })
		const result = await persistReviewEnvironmentApproval(
			manager,
			{
				repository,
				allowed: [candidate(cache)],
				declined: [],
				settings: emptySettings(),
			},
			globalPath,
		)
		expect(result.applied).toEqual([])
		expect(result.gaps).toContainEqual(expect.objectContaining({ kind: "environment_settings_conflict" }))
		expect(readFileSync(globalPath, "utf8")).toBe(before)
	})

	it("uses the managed marker to append a later candidate without replacing the generated profile", async () => {
		const manager = SettingsManager.create(cwd, agentDir, { projectTrusted: true })
		const firstCache = join(sandbox, "first-cache")
		const secondCache = join(sandbox, "second-cache")
		mkdirSync(firstCache)
		mkdirSync(secondCache)
		const first = candidate(firstCache, "first")
		await persistReviewEnvironmentApproval(
			manager,
			{
				repository,
				allowed: [first],
				declined: [],
				settings: emptySettings(),
			},
			join(agentDir, "settings.json"),
		)
		const firstSettings = reviewEnvironmentWithCandidates(emptySettings(), repository, [first])
		const second = candidate(secondCache, "second")
		const result = await persistReviewEnvironmentApproval(
			manager,
			{
				repository,
				allowed: [second],
				declined: [],
				settings: firstSettings,
			},
			join(agentDir, "settings.json"),
		)
		expect(result.applied).toEqual(["second"])
		const environment = (
			manager.getGlobalSettings() as unknown as {
				review: { environment: ReviewEnvironmentSettings & { managedRepositories: string[] } }
			}
		).review.environment
		expect(environment.caches.map((cache) => cache.id).sort()).toEqual(["auto-first", "auto-second"])
		expect(environment.profiles.repositories[repository]?.readOnlyCaches.sort()).toEqual(["auto-first", "auto-second"])
		expect(environment.managedRepositories).toEqual([repository])
	})

	it("serializes concurrent read-modify-write transactions across managers", async () => {
		const settingsPath = join(agentDir, "settings.json")
		const otherRepository = join(sandbox, "other-repository")
		const otherCache = join(sandbox, "other-cache")
		mkdirSync(otherRepository)
		mkdirSync(otherCache)
		const firstManager = SettingsManager.create(cwd, agentDir, { projectTrusted: true })
		const secondManager = SettingsManager.create(cwd, agentDir, { projectTrusted: true })
		await firstManager.reload()
		await secondManager.reload()
		await Promise.all([
			persistReviewEnvironmentApproval(
				firstManager,
				{ repository, allowed: [candidate(cache)], declined: [], settings: emptySettings() },
				settingsPath,
			),
			persistReviewEnvironmentApproval(
				secondManager,
				{
					repository: otherRepository,
					allowed: [candidate(otherCache, "other")],
					declined: [],
					settings: emptySettings(),
				},
				settingsPath,
			),
		])
		const environment = (
			SettingsManager.create(cwd, agentDir, { projectTrusted: true }).getGlobalSettings() as unknown as {
				review: { environment: ReviewEnvironmentSettings & { managedRepositories: string[] } }
			}
		).review.environment
		expect(environment.caches.map((entry) => entry.id).sort()).toEqual(["auto-other", "auto-store"])
		expect(Object.keys(environment.profiles.repositories).sort()).toEqual([otherRepository, repository].sort())
		expect(environment.managedRepositories.sort()).toEqual([otherRepository, repository].sort())
	})
})
