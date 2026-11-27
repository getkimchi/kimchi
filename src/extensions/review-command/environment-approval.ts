import { mkdir, open, readFile } from "node:fs/promises"
import { dirname } from "node:path"
import type { SettingsManager } from "@earendil-works/pi-coding-agent"
import { lock } from "proper-lockfile"
import { writeReviewJson } from "../review-panel/output.js"
import { parseTrustedReviewEnvironment } from "../review-runner/environment.js"
import type {
	ReviewEnvironmentGap,
	ReviewEnvironmentPlannedCandidate,
	ReviewEnvironmentSettings,
} from "../review-runner/index.js"
import {
	DEFAULT_REVIEW_ENVIRONMENT_PLANNING,
	parseReviewEnvironmentPlanningSettings,
	reviewEnvironmentWithCandidates,
} from "../review-runner/index.js"

export type ReviewEnvironmentApprovalManager = Pick<
	SettingsManager,
	"getGlobalSettings" | "getProjectSettings" | "reload" | "flush" | "drainErrors"
>

function object(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value)
}

function conflict(name: string, note: string): ReviewEnvironmentGap {
	return { kind: "environment_settings_conflict", name, note }
}

interface ApprovalDecision {
	repository: string
	allowed: readonly ReviewEnvironmentPlannedCandidate[]
	declined: readonly ReviewEnvironmentPlannedCandidate[]
	settings: ReviewEnvironmentSettings
}

interface ApprovalOutcome {
	settings: ReviewEnvironmentSettings
	gaps: ReviewEnvironmentGap[]
	applied: string[]
}

async function readGlobalSettings(settingsPath: string): Promise<Record<string, unknown>> {
	let contents: string
	try {
		contents = await readFile(settingsPath, "utf8")
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {}
		throw error
	}
	if (!contents.trim()) return {}
	const value: unknown = JSON.parse(contents)
	if (!object(value)) throw new Error("Global settings must be a JSON object.")
	return value
}

/** Merge only the latest settings read inside the global file lock. Never base
 * this write on the detection request's older settings snapshot. */
async function updateLockedEnvironment(settingsPath: string, decision: ApprovalDecision): Promise<ApprovalOutcome> {
	const gaps: ReviewEnvironmentGap[] = []
	const current = await readGlobalSettings(settingsPath)
	const review = object(current.review) ? current.review : {}
	const rawEnvironment = object(review.environment) ? structuredClone(review.environment) : {}
	const parsedPlanning = parseReviewEnvironmentPlanningSettings(rawEnvironment)
	gaps.push(...parsedPlanning.gaps)
	const parsedEnvironment = parseTrustedReviewEnvironment(rawEnvironment)
	const invalidHandWrittenEnvironment = parsedEnvironment.gaps.some(
		(gap) => gap.kind === "invalid_environment_settings",
	)
	let nextSettings = parsedEnvironment.settings
	const rawProfiles = object(rawEnvironment.profiles) ? rawEnvironment.profiles : {}
	const repositories = object(rawProfiles.repositories) ? rawProfiles.repositories : {}
	const managed = new Set(
		Array.isArray(rawEnvironment.managedRepositories)
			? rawEnvironment.managedRepositories.filter((entry): entry is string => typeof entry === "string")
			: [],
	)
	const allowed: ReviewEnvironmentPlannedCandidate[] = []
	if (decision.allowed.length) {
		if (invalidHandWrittenEnvironment) {
			gaps.push(
				conflict(
					"review.environment",
					"Existing hand-written environment settings fail validation; automatic planning preserved them byte-for-byte and enabled nothing new.",
				),
			)
		} else if (repositories[decision.repository] !== undefined && !managed.has(decision.repository)) {
			gaps.push(
				conflict(
					decision.repository,
					"A hand-written repository environment profile already exists; automatic planning left it unchanged and did not enable new candidates.",
				),
			)
		} else {
			for (const candidate of decision.allowed) {
				const cacheId = `auto-${candidate.id}`
				const existingCache = nextSettings.caches.find((cache) => cache.id === cacheId)
				if (existingCache && existingCache.path !== candidate.canonicalPath) {
					gaps.push(
						conflict(cacheId, "A hand-written cache with this ID has a different path; it was not overwritten."),
					)
					continue
				}
				const profile = nextSettings.profiles.repositories[decision.repository] ?? nextSettings.profiles.default
				const conflictingEnv = Object.entries(candidate.env).find(([name, value]) => {
					const existing = profile?.env[name]
					return existing !== undefined && existing !== value
				})
				if (conflictingEnv) {
					gaps.push(
						conflict(
							candidate.id,
							`Environment variable ${conflictingEnv[0]} already has a hand-written value; it was not overwritten.`,
						),
					)
					continue
				}
				nextSettings = reviewEnvironmentWithCandidates(nextSettings, decision.repository, [candidate])
				allowed.push(candidate)
			}
			if (allowed.length) {
				rawEnvironment.caches = nextSettings.caches
				rawEnvironment.toolchains = nextSettings.toolchains
				rawEnvironment.profiles = nextSettings.profiles
				rawEnvironment.managedRepositories = [...managed.add(decision.repository)].sort()
			}
		}
	}
	if (decision.declined.length) {
		const declines = new Map(
			parsedPlanning.settings.declines.map((decline) => [`${decline.repository}\0${decline.path}`, decline]),
		)
		for (const candidate of decision.declined) {
			declines.set(`${decision.repository}\0${candidate.canonicalPath}`, {
				repository: decision.repository,
				path: candidate.canonicalPath,
			})
		}
		rawEnvironment.declines = [...declines.values()].sort((left, right) =>
			`${left.repository}\0${left.path}`.localeCompare(`${right.repository}\0${right.path}`),
		)
	}
	if (!allowed.length && !decision.declined.length) return { settings: nextSettings, gaps, applied: [] }
	if (rawEnvironment.autoPlan === undefined) rawEnvironment.autoPlan = DEFAULT_REVIEW_ENVIRONMENT_PLANNING.autoPlan
	await writeReviewJson(settingsPath, {
		...current,
		review: { ...review, environment: rawEnvironment },
	})
	return { settings: nextSettings, gaps, applied: allowed.map((candidate) => candidate.id) }
}

export async function persistReviewEnvironmentApproval(
	manager: ReviewEnvironmentApprovalManager,
	decision: ApprovalDecision,
	settingsPath: string,
): Promise<ApprovalOutcome> {
	await mkdir(dirname(settingsPath), { recursive: true, mode: 0o700 })
	await (await open(settingsPath, "a", 0o600)).close()
	const release = await lock(settingsPath, {
		realpath: false,
		stale: 10_000,
		update: 5000,
		retries: { retries: 220, factor: 1, minTimeout: 50, maxTimeout: 50 },
	})
	let outcome: ApprovalOutcome
	try {
		outcome = await updateLockedEnvironment(settingsPath, decision)
	} finally {
		await release()
	}
	// SettingsManager uses the same proper-lockfile resource, so reload outside
	// the completed read/merge/write transaction rather than nesting its lock.
	await manager.reload()
	for (const error of manager.drainErrors()) {
		if (error.scope === "global") {
			return {
				settings: decision.settings,
				gaps: [
					...outcome.gaps,
					{ kind: "environment_settings_write", name: error.path ?? settingsPath, note: error.error.message },
				],
				applied: [],
			}
		}
	}
	return outcome
}
