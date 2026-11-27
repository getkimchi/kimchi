import { execFile } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { lstat, mkdir, open, readFile, realpath, rename, rm } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, parse, relative, resolve } from "node:path"
import { promisify } from "node:util"
import { writeReviewJson } from "../review-panel/output.js"
import type {
	ReviewEnvironmentGap,
	ReviewEnvironmentProbe,
	ReviewEnvironmentSettings,
	ReviewEnvironmentSpec,
} from "./environment.js"
import { emptyReviewEnvironmentSpec, REVIEW_ENVIRONMENT_PROBE_TIMEOUT_MS } from "./environment.js"
import type { ReviewEnvironmentExecutableIdentity, ReviewEnvironmentLocateResult } from "./environment-locate.js"

export const REVIEW_ENVIRONMENT_DETECTION_VERSION = "review-environment-detection/v2"
export const REVIEW_ENVIRONMENT_EVIDENCE_VERSION = "review-environment-evidence/v2"
export const REVIEW_ENVIRONMENT_PLAN_VERSION = "review-environment-plan/v2"
export const DEFAULT_REVIEW_ENVIRONMENT_QUESTION_TIMEOUT_MS = 60_000
const MAX_CANDIDATES = 8
const MAX_EVIDENCE_FILES = 12
const MAX_BASE_FILE_LIST = 4000
const MAX_SOURCE_BYTES = 256 * 1024
const SIZE_TIMEOUT_MS = 1_000
const execFileAsync = promisify(execFile)

export interface ReviewEnvironmentCandidate {
	id: string
	purpose: string
	evidence: { file: string; reason: string }
	locateCommand: string[]
	env: Record<string, string>
	probe?: ReviewEnvironmentProbe
}

export interface ReviewEnvironmentDecline {
	repository: string
	path: string
}

export interface ReviewEnvironmentPlanningSettings {
	autoPlan: boolean
	questionTimeoutMs: number
	detectionTimeoutMs: number
	detectionMaxTurns: number
	detectionTokenBudget: number
	declines: ReviewEnvironmentDecline[]
}

export const DEFAULT_REVIEW_ENVIRONMENT_PLANNING: ReviewEnvironmentPlanningSettings = {
	autoPlan: true,
	questionTimeoutMs: DEFAULT_REVIEW_ENVIRONMENT_QUESTION_TIMEOUT_MS,
	detectionTimeoutMs: 90_000,
	detectionMaxTurns: 8,
	detectionTokenBudget: 8_000,
	declines: [],
}

export function parseReviewEnvironmentPlanningSettings(value: unknown): {
	settings: ReviewEnvironmentPlanningSettings
	gaps: ReviewEnvironmentGap[]
} {
	if (value === undefined) return { settings: structuredClone(DEFAULT_REVIEW_ENVIRONMENT_PLANNING), gaps: [] }
	try {
		const environment = object(value)
		keys(
			environment,
			["caches", "toolchains", "profiles", "autoPlan", "planning", "declines", "managedRepositories"],
			"review.environment",
		)
		if (environment.autoPlan !== undefined && typeof environment.autoPlan !== "boolean") {
			throw new Error("review.environment.autoPlan must be a boolean.")
		}
		const limits = environment.planning === undefined ? {} : object(environment.planning)
		keys(
			limits,
			["questionTimeoutMs", "detectionTimeoutMs", "detectionMaxTurns", "detectionTokenBudget"],
			"review.environment.planning",
		)
		const integer = (name: string, fallback: number, minimum: number, maximum: number): number => {
			const configured = limits[name] ?? fallback
			if (!Number.isSafeInteger(configured) || (configured as number) < minimum || (configured as number) > maximum) {
				throw new Error(`review.environment.planning.${name} must be an integer from ${minimum} to ${maximum}.`)
			}
			return configured as number
		}
		const declineValues = environment.declines ?? []
		if (!Array.isArray(declineValues) || declineValues.length > 1024)
			throw new Error("review.environment.declines must be an array with at most 1024 entries.")
		const declines = declineValues.map((entry, index) => {
			const decline = object(entry)
			keys(decline, ["repository", "path"], `Decline ${index}`)
			const repository = text(decline.repository, `Decline ${index} repository`)
			const path = text(decline.path, `Decline ${index} path`)
			if (!isAbsolute(repository) || !isAbsolute(path)) throw new Error("Decline repository and path must be absolute.")
			return { repository: resolve(repository), path: resolve(path) }
		})
		return {
			settings: {
				autoPlan: environment.autoPlan !== false,
				questionTimeoutMs: integer("questionTimeoutMs", DEFAULT_REVIEW_ENVIRONMENT_QUESTION_TIMEOUT_MS, 1000, 600_000),
				detectionTimeoutMs: integer(
					"detectionTimeoutMs",
					DEFAULT_REVIEW_ENVIRONMENT_PLANNING.detectionTimeoutMs,
					1000,
					300_000,
				),
				detectionMaxTurns: integer("detectionMaxTurns", DEFAULT_REVIEW_ENVIRONMENT_PLANNING.detectionMaxTurns, 1, 16),
				detectionTokenBudget: integer(
					"detectionTokenBudget",
					DEFAULT_REVIEW_ENVIRONMENT_PLANNING.detectionTokenBudget,
					1024,
					32_768,
				),
				declines,
			},
			gaps: [],
		}
	} catch (error) {
		return {
			settings: structuredClone(DEFAULT_REVIEW_ENVIRONMENT_PLANNING),
			gaps: [
				{
					kind: "invalid_environment_planning",
					name: "review.environment.planning",
					note: error instanceof Error ? error.message : String(error),
				},
			],
		}
	}
}

export type ReviewEnvironmentCandidateStatus =
	| "detected"
	| "already-approved"
	| "approved-now"
	| "this-review-only"
	| "declined"
	| "rejected"
	| "timed-out"
	| "missing"

export interface ReviewEnvironmentPlannedCandidate extends ReviewEnvironmentCandidate {
	canonicalPath: string
	resolvedExecutable?: ReviewEnvironmentExecutableIdentity
	locateFailure?: "command" | "path"
	sizeBytes?: number
	probeStatus: "passed" | "failed" | "not-declared" | "not-run"
	probeExitCode?: number
	status: ReviewEnvironmentCandidateStatus
	note?: string
}

export interface ReviewEnvironmentPlanReceipt {
	schema_version: typeof REVIEW_ENVIRONMENT_PLAN_VERSION
	repository: string
	detectionDigest?: string
	detectionCache: "hit" | "miss" | "disabled" | "error" | "unavailable"
	candidates: ReviewEnvironmentPlannedCandidate[]
	gaps: ReviewEnvironmentGap[]
}

export interface ReviewEnvironmentPlanningInput {
	repository: string
	baseSha: string
	headSha: string
	contextDir: string
	outputDir: string
	checkoutPath: string
	gitDir: string
	worktreeRoot?: string
	interactive: boolean
	settings: ReviewEnvironmentSettings
	planning?: ReviewEnvironmentPlanningSettings
	signal?: AbortSignal
}

export interface ReviewEnvironmentDetectionSource {
	path: string
	base?: string
	digest: string
	size: number
	exists: boolean
}

export interface ReviewEnvironmentDetectionRequest {
	repository: string
	baseSha: string
	files: string[]
	sources: ReviewEnvironmentDetectionSource[]
	signal: AbortSignal
}

export interface ReviewEnvironmentPlanningDependencies {
	git: (args: readonly string[], signal?: AbortSignal) => Promise<string>
	selectFiles?: (request: ReviewEnvironmentDetectionRequest) => Promise<unknown>
	detect: (request: ReviewEnvironmentDetectionRequest) => Promise<unknown>
	readBaseFile: (path: string, signal?: AbortSignal) => Promise<{ digest: string; size: number; contents?: string }>
	identify: (argv0: string, settings: ReviewEnvironmentSettings) => Promise<ReviewEnvironmentExecutableIdentity>
	locate: (
		argv: readonly string[],
		settings: ReviewEnvironmentSettings,
		signal?: AbortSignal,
	) => Promise<ReviewEnvironmentLocateResult>
	trial: (
		candidate: ReviewEnvironmentPlannedCandidate,
		settings: ReviewEnvironmentSettings,
		signal?: AbortSignal,
	) => Promise<{ passed: boolean; note: string; exitCode?: number }>
	ask: (
		candidates: readonly ReviewEnvironmentPlannedCandidate[],
		timeoutMs: number,
		signal?: AbortSignal,
	) => Promise<"allow" | "once" | "decline" | undefined>
	persist: (decision: {
		repository: string
		allowed: readonly ReviewEnvironmentPlannedCandidate[]
		declined: readonly ReviewEnvironmentPlannedCandidate[]
		settings: ReviewEnvironmentSettings
	}) => Promise<{ settings: ReviewEnvironmentSettings; gaps: ReviewEnvironmentGap[]; applied: string[] }>
	cachePath: (repository: string) => string
	now: () => number
}

type ExecutableFingerprint = ReviewEnvironmentExecutableIdentity | { error: string }

interface DetectionCache {
	schema_version: typeof REVIEW_ENVIRONMENT_DETECTION_VERSION
	digest: string
	files: string[]
	executables: Record<string, ExecutableFingerprint>
	candidates: ReviewEnvironmentCandidate[]
}

function object(value: unknown): Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected an object.")
	return value as Record<string, unknown>
}

function keys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
	for (const key of Object.keys(value)) {
		if (!allowed.includes(key)) throw new Error(`${label} contains unknown key ${JSON.stringify(key)}.`)
	}
}

function text(value: unknown, label: string, maximum = 4096): string {
	if (typeof value !== "string") throw new Error(`${label} must be a string.`)
	const result = value.trim()
	if (!result || result.includes("\0") || Buffer.byteLength(result, "utf8") > maximum) {
		throw new Error(`${label} must be non-empty, NUL-free, and at most ${maximum} bytes.`)
	}
	return result
}

function id(value: unknown): string {
	const result = text(value, "Candidate ID", 80)
	if (!/^[A-Za-z0-9_-]+$/.test(result)) throw new Error("Candidate ID has an invalid format.")
	return result
}

function repositoryRelative(value: unknown, label: string): string {
	const result = text(value, label, 512)
	if (isAbsolute(result) || result.split(/[\\/]/).some((part) => part === "..")) {
		throw new Error(`${label} must be a repository-relative path.`)
	}
	return result.replaceAll("\\", "/")
}

function parseProbe(value: unknown): ReviewEnvironmentProbe {
	const probe = object(value)
	keys(probe, ["id", "argv", "cwd", "timeoutMs", "required"], "Candidate probe")
	const argvValue = probe.argv
	if (!Array.isArray(argvValue) || argvValue.length === 0 || argvValue.length > 32) {
		throw new Error("Candidate probe argv must contain from 1 to 32 arguments.")
	}
	const argv = argvValue.map((argument, index) => text(argument, `Candidate probe argv[${index}]`, 4096))
	if (
		!Number.isSafeInteger(probe.timeoutMs) ||
		(probe.timeoutMs as number) < 1 ||
		(probe.timeoutMs as number) > REVIEW_ENVIRONMENT_PROBE_TIMEOUT_MS
	) {
		throw new Error(`Candidate probe timeoutMs must be from 1 to ${REVIEW_ENVIRONMENT_PROBE_TIMEOUT_MS}.`)
	}
	if (probe.required !== undefined && typeof probe.required !== "boolean") {
		throw new Error("Candidate probe required must be a boolean.")
	}
	return {
		id: id(probe.id),
		argv,
		cwd: probe.cwd === undefined ? "." : repositoryRelative(probe.cwd, "Candidate probe cwd"),
		timeoutMs: probe.timeoutMs as number,
		required: probe.required !== false,
	}
}

export function parseReviewEnvironmentDetection(value: unknown): {
	candidates: ReviewEnvironmentCandidate[]
	gaps: ReviewEnvironmentGap[]
} {
	const gaps: ReviewEnvironmentGap[] = []
	try {
		const detection = object(value)
		keys(detection, ["schema_version", "candidates"], "Environment detection")
		if (detection.schema_version !== REVIEW_ENVIRONMENT_DETECTION_VERSION) {
			throw new Error(`Environment detection schema_version must be ${REVIEW_ENVIRONMENT_DETECTION_VERSION}.`)
		}
		if (!Array.isArray(detection.candidates) || detection.candidates.length > MAX_CANDIDATES) {
			throw new Error(`Environment detection candidates must contain at most ${MAX_CANDIDATES} entries.`)
		}
		const ids = new Set<string>()
		const candidates: ReviewEnvironmentCandidate[] = []
		for (const [index, raw] of detection.candidates.entries()) {
			try {
				const candidate = object(raw)
				keys(candidate, ["id", "purpose", "evidence", "locateCommand", "env", "probe"], `Candidate ${index}`)
				const candidateId = id(candidate.id)
				if (ids.has(candidateId)) throw new Error("Candidate IDs must be unique.")
				ids.add(candidateId)
				const evidence = object(candidate.evidence)
				keys(evidence, ["file", "reason"], `Candidate ${candidateId} evidence`)
				const env: Record<string, string> = {}
				for (const [name, rawValue] of Object.entries(object(candidate.env))) {
					if (
						!/^[A-Z_][A-Z0-9_]*$/.test(name) ||
						/^(?:LD_|DYLD_)/.test(name) ||
						new Set(["PATH", "HOME", "SHELL", "ENV", "BASH_ENV", "IFS", "PS4"]).has(name) ||
						typeof rawValue !== "string" ||
						!/^(?:\$\{(?:cache:[A-Za-z0-9_-]+|worktree|scratch)\})(?:\/[A-Za-z0-9._-]+)*$/.test(rawValue)
					) {
						throw new Error(`Candidate ${candidateId} environment ${name} has an invalid name or value.`)
					}
					if (/\$\{cache:([^}]+)\}/.test(rawValue)) {
						const cacheReference = /\$\{cache:([^}]+)\}/.exec(rawValue)?.[1]
						if (cacheReference !== candidateId && cacheReference !== `auto-${candidateId}`) {
							throw new Error(`Candidate ${candidateId} environment ${name} references another cache.`)
						}
					}
					env[name] = rawValue
				}
				if (
					!Array.isArray(candidate.locateCommand) ||
					candidate.locateCommand.length === 0 ||
					candidate.locateCommand.length > 32
				) {
					throw new Error("Candidate locateCommand must be an argv array with from 1 to 32 entries.")
				}
				const locateCommand = candidate.locateCommand.map((argument, argumentIndex) =>
					text(argument, `Candidate locateCommand argv[${argumentIndex}]`),
				)
				candidates.push({
					id: candidateId,
					purpose: text(candidate.purpose, `Candidate ${candidateId} purpose`, 500),
					evidence: {
						file: repositoryRelative(evidence.file, `Candidate ${candidateId} evidence file`),
						reason: text(evidence.reason, `Candidate ${candidateId} evidence reason`, 500),
					},
					locateCommand,
					env,
					...(candidate.probe === undefined ? {} : { probe: parseProbe(candidate.probe) }),
				})
			} catch (error) {
				gaps.push({
					kind: "invalid_environment_candidate",
					name: `candidate-${index}`,
					note: `Detection candidate was ignored: ${error instanceof Error ? error.message : String(error)}`,
				})
			}
		}
		return { candidates, gaps }
	} catch (error) {
		return {
			candidates: [],
			gaps: [
				{
					kind: "invalid_environment_detection",
					name: "environment-planning",
					note: `Detection output was ignored: ${error instanceof Error ? error.message : String(error)}`,
				},
			],
		}
	}
}

function contained(parent: string, candidate: string): boolean {
	const remainder = relative(parent, candidate)
	return remainder === "" || (!remainder.startsWith("..") && !isAbsolute(remainder))
}

function overlaps(left: string, right: string): boolean {
	return contained(left, right) || contained(right, left)
}

function credentialStore(path: string): boolean {
	return path.split(/[\\/]/).some((part) => /^(?:\.ssh|\.gnupg|keychains?|credentials?|secrets?|tokens?)$/i.test(part))
}

function automaticCandidateHomeViolation(
	home: string,
	candidate: string,
	xdg: NodeJS.ProcessEnv = process.env,
): string | undefined {
	if (!contained(home, candidate)) return undefined
	const configurationRoots = [
		xdg.XDG_CONFIG_HOME && isAbsolute(xdg.XDG_CONFIG_HOME) ? xdg.XDG_CONFIG_HOME : join(home, ".config"),
		join(home, "Library", "Preferences"),
		join(home, "Library", "Keychains"),
	]
	if (configurationRoots.some((root) => overlaps(root, candidate))) return "home-configuration"
	const cacheRoot = xdg.XDG_CACHE_HOME && isAbsolute(xdg.XDG_CACHE_HOME) ? xdg.XDG_CACHE_HOME : join(home, ".cache")
	const validCacheRoot = cacheRoot !== home && !configurationRoots.some((root) => overlaps(root, cacheRoot))
	const allowedCacheRoots = validCacheRoot ? [cacheRoot, join(home, "Library", "Caches")] : []
	const firstPart = relative(home, candidate).split(/[\\/]/, 1)[0] ?? ""
	if (firstPart.startsWith(".") && !allowedCacheRoots.some((root) => contained(root, candidate))) {
		return "hidden-home-directory"
	}
	return undefined
}

function locateRejectionClass(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error)
	if (message.includes("root or HOME itself")) return "filesystem-root-or-home"
	if (message.includes("Credential store")) return "credential-store"
	if (message.includes("protected review path") || message.includes("overlaps")) return "protected-path-overlap"
	if (message === "home-configuration" || message === "hidden-home-directory") return message
	return "not-an-existing-absolute-directory"
}

async function canonicalDirectory(path: string): Promise<string> {
	const metadata = await lstat(path)
	if (metadata.isSymbolicLink() || !metadata.isDirectory())
		throw new Error("Path must be an existing, non-symlink directory.")
	return realpath(path)
}

async function directorySize(path: string): Promise<number | undefined> {
	if (process.platform === "win32") return undefined
	try {
		const { stdout } = await execFileAsync("du", ["-sk", path], { timeout: SIZE_TIMEOUT_MS, maxBuffer: 1024 })
		const kib = Number(stdout.trim().split(/\s+/, 1)[0])
		return Number.isSafeInteger(kib) && kib >= 0 ? kib * 1024 : undefined
	} catch {
		return undefined
	}
}

export async function validateReviewEnvironmentCandidate(
	candidate: ReviewEnvironmentCandidate & { path: string; resolvedExecutable?: ReviewEnvironmentExecutableIdentity },
	input: Pick<
		ReviewEnvironmentPlanningInput,
		"repository" | "contextDir" | "outputDir" | "checkoutPath" | "gitDir" | "worktreeRoot"
	>,
): Promise<ReviewEnvironmentPlannedCandidate> {
	const { path: rejectedOutput, ...candidateData } = candidate
	const base: ReviewEnvironmentPlannedCandidate = {
		...candidateData,
		canonicalPath: "",
		probeStatus: candidate.probe ? "not-run" : "not-declared",
		status: "detected",
	}
	try {
		if (!isAbsolute(candidate.path)) throw new Error("Located path must be absolute.")
		const canonicalPath = await canonicalDirectory(candidate.path)
		const canonicalHome = await realpath(homedir()).catch(() => resolve(homedir()))
		if (canonicalPath === parse(canonicalPath).root || canonicalPath === canonicalHome)
			throw new Error("A filesystem root or HOME itself cannot be a cache.")
		if (credentialStore(canonicalPath)) throw new Error("Credential stores cannot be exposed as caches.")
		const homeViolation = automaticCandidateHomeViolation(canonicalHome, canonicalPath)
		if (homeViolation) throw new Error(homeViolation)
		for (const forbiddenValue of [
			input.repository,
			input.contextDir,
			input.outputDir,
			input.checkoutPath,
			input.gitDir,
			input.worktreeRoot,
		]) {
			if (!forbiddenValue) continue
			const forbidden = await realpath(forbiddenValue).catch(() => resolve(forbiddenValue))
			if (overlaps(canonicalPath, forbidden)) throw new Error(`Candidate overlaps protected review path ${forbidden}.`)
		}
		const sizeBytes = await directorySize(canonicalPath)
		return {
			...base,
			canonicalPath,
			...(sizeBytes === undefined ? {} : { sizeBytes }),
		}
	} catch (error) {
		return {
			...base,
			status: "rejected",
			locateFailure: "path",
			note: `Locate ${JSON.stringify(candidate.locateCommand)} rejected output: ${locateRejectionClass(error)}; ${Buffer.byteLength(rejectedOutput, "utf8")} chars.`,
		}
	}
}

function cacheId(candidate: ReviewEnvironmentCandidate): string {
	return `auto-${candidate.id}`
}

function candidateEnvironment(candidate: ReviewEnvironmentCandidate): Record<string, string> {
	return Object.fromEntries(
		Object.entries(candidate.env).map(([name, value]) => [
			name,
			value.replaceAll(`\${cache:${candidate.id}}`, `\${cache:${cacheId(candidate)}}`),
		]),
	)
}

export function reviewEnvironmentCandidateSpec(candidate: ReviewEnvironmentPlannedCandidate): ReviewEnvironmentSpec {
	return {
		...emptyReviewEnvironmentSpec(),
		readOnlyCaches: [cacheId(candidate)],
		env: candidateEnvironment(candidate),
		...(candidate.probe ? { probes: [structuredClone(candidate.probe)] } : {}),
	}
}

export function reviewEnvironmentWithCandidates(
	settings: ReviewEnvironmentSettings,
	repository: string,
	candidates: readonly ReviewEnvironmentPlannedCandidate[],
): ReviewEnvironmentSettings {
	const next = structuredClone(settings)
	const profile = next.profiles.repositories[repository] ?? next.profiles.default ?? emptyReviewEnvironmentSpec()
	const merged: ReviewEnvironmentSpec = {
		...structuredClone(profile),
		readOnlyCaches: [...profile.readOnlyCaches],
		privateDirs: [...profile.privateDirs],
		env: { ...profile.env },
		setup: [...profile.setup],
		probes: [...profile.probes],
	}
	for (const candidate of candidates) {
		const id = cacheId(candidate)
		if (!next.caches.some((cache) => cache.id === id))
			next.caches.push({ id, path: candidate.canonicalPath, description: candidate.purpose })
		if (!merged.readOnlyCaches.includes(id)) merged.readOnlyCaches.push(id)
		Object.assign(merged.env, candidateEnvironment(candidate))
		if (candidate.probe && !merged.probes.some((probe) => probe.id === candidate.probe?.id))
			merged.probes.push(structuredClone(candidate.probe))
	}
	next.profiles.repositories[repository] = merged
	return next
}

function approvedCandidate(
	candidate: ReviewEnvironmentPlannedCandidate,
	settings: ReviewEnvironmentSettings,
	repository: string,
): boolean {
	const profile = settings.profiles.repositories[repository] ?? settings.profiles.default
	if (!profile) return false
	return profile.readOnlyCaches.some((id) => {
		const cache = settings.caches.find((entry) => entry.id === id)
		return (
			cache !== undefined &&
			(cache.id === cacheId(candidate) || resolve(cache.path) === resolve(candidate.canonicalPath))
		)
	})
}

function declinedCandidate(
	candidate: ReviewEnvironmentPlannedCandidate,
	planning: ReviewEnvironmentPlanningSettings,
	repository: string,
): boolean {
	return planning.declines.some(
		(decline) => decline.repository === repository && resolve(decline.path) === resolve(candidate.canonicalPath),
	)
}

export function parseReviewEnvironmentEvidenceSelection(value: unknown, baseFiles: readonly string[]): string[] {
	const selection = object(value)
	keys(selection, ["schema_version", "files"], "Environment evidence selection")
	if (selection.schema_version !== REVIEW_ENVIRONMENT_EVIDENCE_VERSION) {
		throw new Error(`Environment evidence selection schema_version must be ${REVIEW_ENVIRONMENT_EVIDENCE_VERSION}.`)
	}
	if (!Array.isArray(selection.files) || selection.files.length > MAX_EVIDENCE_FILES) {
		throw new Error(`Environment evidence selection files must contain at most ${MAX_EVIDENCE_FILES} entries.`)
	}
	const base = new Set(baseFiles)
	const files: string[] = []
	for (const [index, raw] of selection.files.entries()) {
		const path = repositoryRelative(raw, `Evidence selection files[${index}]`)
		if (!base.has(path)) throw new Error(`Evidence selection file ${path} is absent from the merge-base tree.`)
		if (!files.includes(path)) files.push(path)
	}
	return files
}

async function readBaseSources(
	files: readonly string[],
	deps: ReviewEnvironmentPlanningDependencies,
	signal?: AbortSignal,
): Promise<ReviewEnvironmentDetectionSource[]> {
	const sources: ReviewEnvironmentDetectionSource[] = []
	for (const path of [...new Set(files)].sort().slice(0, MAX_EVIDENCE_FILES)) {
		try {
			const result = await deps.readBaseFile(path, signal)
			if (
				typeof result.digest !== "string" ||
				!/^[a-f0-9]{64}$/.test(result.digest) ||
				!Number.isSafeInteger(result.size) ||
				result.size < 0 ||
				(result.contents !== undefined && typeof result.contents !== "string")
			) {
				throw new Error("Invalid base evidence result.")
			}
			sources.push({
				path,
				digest: result.digest,
				size: result.size,
				exists: true,
				...(result.contents === undefined || result.size > MAX_SOURCE_BYTES ? {} : { base: result.contents }),
			})
		} catch {
			sources.push({ path, digest: "missing", size: 0, exists: false })
		}
	}
	return sources
}

function baseSourcesDigest(baseFiles: readonly string[], sources: readonly ReviewEnvironmentDetectionSource[]): string {
	return createHash("sha256")
		.update(
			JSON.stringify({
				baseFiles,
				sources: sources.map((source) => ({
					path: source.path,
					digest: source.digest,
					size: source.size,
					exists: source.exists,
					includedInPrompt: source.base !== undefined,
				})),
			}),
		)
		.digest("hex")
}

function candidatesWithBaseEvidence(
	detected: readonly ReviewEnvironmentCandidate[],
	sources: readonly ReviewEnvironmentDetectionSource[],
): { candidates: ReviewEnvironmentCandidate[]; gaps: ReviewEnvironmentGap[] } {
	const available = new Map(sources.map((source) => [source.path, source.exists]))
	const candidates: ReviewEnvironmentCandidate[] = []
	const gaps: ReviewEnvironmentGap[] = []
	for (const candidate of detected) {
		if (available.get(candidate.evidence.file) !== true) {
			gaps.push({
				kind: "invalid_environment_evidence",
				name: candidate.id,
				note: "Candidate evidence was not read from the merge-base tree; no locator was run.",
			})
		} else candidates.push(candidate)
	}
	return { candidates, gaps }
}

function readCache(value: unknown): DetectionCache | undefined {
	try {
		const cache = object(value)
		if (
			cache.schema_version !== REVIEW_ENVIRONMENT_DETECTION_VERSION ||
			typeof cache.digest !== "string" ||
			!Array.isArray(cache.files) ||
			cache.files.some((file) => typeof file !== "string")
		) {
			return undefined
		}
		const fingerprints = object(cache.executables)
		const executables: Record<string, ExecutableFingerprint> = {}
		for (const [name, raw] of Object.entries(fingerprints)) {
			const entry = object(raw)
			if (typeof entry.error === "string") executables[name] = { error: entry.error }
			else if (typeof entry.path === "string" && typeof entry.mtimeMs === "number" && typeof entry.size === "number") {
				executables[name] = { path: entry.path, mtimeMs: entry.mtimeMs, size: entry.size }
			} else return undefined
		}
		const parsed = parseReviewEnvironmentDetection({
			schema_version: REVIEW_ENVIRONMENT_DETECTION_VERSION,
			candidates: cache.candidates,
		})
		if (parsed.gaps.some((gap) => gap.kind === "invalid_environment_detection")) return undefined
		return {
			schema_version: REVIEW_ENVIRONMENT_DETECTION_VERSION,
			digest: cache.digest,
			files: cache.files as string[],
			executables,
			candidates: parsed.candidates,
		}
	} catch {
		return undefined
	}
}

async function executableFingerprints(
	candidates: readonly ReviewEnvironmentCandidate[],
	input: ReviewEnvironmentPlanningInput,
	deps: ReviewEnvironmentPlanningDependencies,
): Promise<Record<string, ExecutableFingerprint>> {
	const executables: Record<string, ExecutableFingerprint> = {}
	for (const argv0 of [...new Set(candidates.map((candidate) => candidate.locateCommand[0]))].sort()) {
		try {
			executables[argv0] = await deps.identify(argv0, input.settings)
		} catch (error) {
			executables[argv0] = { error: error instanceof Error ? error.message : String(error) }
		}
	}
	return executables
}

function detectionDigest(sourceDigest: string, executables: Record<string, ExecutableFingerprint>): string {
	const ordered = Object.fromEntries(Object.entries(executables).sort(([left], [right]) => left.localeCompare(right)))
	return createHash("sha256").update(sourceDigest).update(JSON.stringify(ordered)).digest("hex")
}

async function atomicDetectionWrite(path: string, value: DetectionCache): Promise<void> {
	await mkdir(dirname(path), { recursive: true, mode: 0o700 })
	const temporary = join(dirname(path), `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`)
	const handle = await open(temporary, "wx", 0o600)
	try {
		await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, "utf8")
		await handle.sync()
	} finally {
		await handle.close()
	}
	try {
		await rename(temporary, path)
	} finally {
		await rm(temporary, { force: true }).catch(() => {})
	}
}

async function detectCandidates(
	input: ReviewEnvironmentPlanningInput,
	planning: ReviewEnvironmentPlanningSettings,
	deps: ReviewEnvironmentPlanningDependencies,
): Promise<{
	candidates: ReviewEnvironmentCandidate[]
	digest?: string
	cache: ReviewEnvironmentPlanReceipt["detectionCache"]
	gaps: ReviewEnvironmentGap[]
}> {
	const timeout = new AbortController()
	const timer = setTimeout(
		() => timeout.abort(new Error("Environment detection time budget expired.")),
		planning.detectionTimeoutMs,
	)
	timer.unref()
	const signal = input.signal ? AbortSignal.any([input.signal, timeout.signal]) : timeout.signal
	const cachePath = deps.cachePath(input.repository)
	try {
		const listed = await deps.git(["ls-tree", "-r", "--name-only", input.baseSha], signal)
		const baseFiles = listed.split("\n").filter(Boolean).slice(0, MAX_BASE_FILE_LIST)
		const cachedText = await readFile(cachePath, "utf8").catch(() => undefined)
		let cachedValue: DetectionCache | undefined
		try {
			cachedValue = cachedText === undefined ? undefined : readCache(JSON.parse(cachedText))
		} catch {
			cachedValue = undefined
		}
		if (cachedValue) {
			const cachedSources = await readBaseSources(cachedValue.files, deps, signal)
			const sourceDigest = baseSourcesDigest(baseFiles, cachedSources)
			const executables = await executableFingerprints(cachedValue.candidates, input, deps)
			const digest = detectionDigest(sourceDigest, executables)
			if (cachedValue.digest === digest) {
				const filtered = candidatesWithBaseEvidence(cachedValue.candidates, cachedSources)
				return { ...filtered, digest, cache: "hit", gaps: filtered.gaps }
			}
		}

		let output: unknown
		let selectedFiles: string[]
		if (deps.selectFiles) {
			const selection = await deps.selectFiles({
				repository: input.repository,
				baseSha: input.baseSha,
				files: baseFiles,
				sources: [],
				signal,
			})
			selectedFiles = parseReviewEnvironmentEvidenceSelection(selection, baseFiles)
			const selectedSources = await readBaseSources(selectedFiles, deps, signal)
			output = await deps.detect({
				repository: input.repository,
				baseSha: input.baseSha,
				files: baseFiles,
				sources: selectedSources,
				signal,
			})
		} else {
			// Test and embedding harnesses may let the candidate itself name its
			// evidence. Production uses the explicit selection step above.
			output = await deps.detect({
				repository: input.repository,
				baseSha: input.baseSha,
				files: baseFiles,
				sources: [],
				signal,
			})
			const preliminary = parseReviewEnvironmentDetection(output)
			selectedFiles = [...new Set(preliminary.candidates.map((candidate) => candidate.evidence.file))].slice(
				0,
				MAX_EVIDENCE_FILES,
			)
		}
		if (signal.aborted) throw signal.reason ?? new Error("Environment detection was cancelled.")
		const sources = await readBaseSources(selectedFiles, deps, signal)
		const sourceDigest = baseSourcesDigest(baseFiles, sources)
		const parsed = parseReviewEnvironmentDetection(output)
		const filtered = candidatesWithBaseEvidence(parsed.candidates, sources)
		const executables = await executableFingerprints(filtered.candidates, input, deps)
		const digest = detectionDigest(sourceDigest, executables)
		if (!parsed.gaps.some((gap) => gap.kind === "invalid_environment_detection")) {
			await atomicDetectionWrite(cachePath, {
				schema_version: REVIEW_ENVIRONMENT_DETECTION_VERSION,
				digest,
				files: sources.map((source) => source.path),
				executables,
				candidates: filtered.candidates,
			})
		}
		return {
			candidates: filtered.candidates,
			digest,
			cache: "miss",
			gaps: [...parsed.gaps, ...filtered.gaps],
		}
	} catch (error) {
		return {
			candidates: [],
			cache: "error",
			gaps: [
				{
					kind: timeout.signal.aborted ? "environment_detection_budget" : "environment_detection_failed",
					name: "environment-planning",
					note: `Automatic environment detection could not complete; using approved caches only: ${error instanceof Error ? error.message : String(error)}`,
				},
			],
		}
	} finally {
		clearTimeout(timer)
	}
}

export function reviewEnvironmentPlanningGaps(receipt: ReviewEnvironmentPlanReceipt): ReviewEnvironmentGap[] {
	const gaps = [...receipt.gaps]
	for (const candidate of receipt.candidates) {
		if (candidate.status === "rejected") {
			gaps.push({
				kind:
					candidate.locateFailure === "command"
						? "environment_locate_failed"
						: candidate.locateFailure === "path"
							? "environment_locate_rejected"
							: "environment_candidate_rejected",
				name: candidate.id,
				note: candidate.note ?? "Candidate was rejected.",
			})
		}
		if (candidate.status === "declined")
			gaps.push({
				kind: "environment_cache_declined",
				name: candidate.id,
				note: `${candidate.canonicalPath} was previously or currently declined; no access was granted.`,
			})
		if (candidate.status === "timed-out")
			gaps.push({
				kind: "environment_approval_timeout",
				name: candidate.id,
				note: `${candidate.canonicalPath} was not approved before the question deadline.`,
			})
		if (candidate.status === "missing")
			gaps.push({
				kind: "environment_cache_missing",
				name: candidate.id,
				note: `${candidate.canonicalPath} needs approval. Run /review interactively once, or add review.environment.caches and a repository profile to user-global settings.`,
			})
	}
	return gaps
}

export async function planReviewEnvironment(
	input: ReviewEnvironmentPlanningInput,
	deps: ReviewEnvironmentPlanningDependencies,
): Promise<{
	settings: ReviewEnvironmentSettings
	receipt: ReviewEnvironmentPlanReceipt
	gaps: ReviewEnvironmentGap[]
}> {
	const planning = input.planning ?? DEFAULT_REVIEW_ENVIRONMENT_PLANNING
	const receipt: ReviewEnvironmentPlanReceipt = {
		schema_version: REVIEW_ENVIRONMENT_PLAN_VERSION,
		repository: input.repository,
		detectionCache: planning.autoPlan ? "miss" : "disabled",
		candidates: [],
		gaps: [],
	}
	const record = (candidate: ReviewEnvironmentPlannedCandidate): void => {
		const index = receipt.candidates.findIndex((entry) => entry.id === candidate.id)
		if (index === -1) receipt.candidates.push(candidate)
		else receipt.candidates[index] = candidate
	}
	const finish = async (settings: ReviewEnvironmentSettings) => {
		await writeReviewJson(join(input.outputDir, "state", "environment-plan.json"), receipt)
		return { settings, receipt, gaps: reviewEnvironmentPlanningGaps(receipt) }
	}
	const persist = async (decision: Parameters<ReviewEnvironmentPlanningDependencies["persist"]>[0]) => {
		try {
			return await deps.persist(decision)
		} catch (error) {
			return {
				settings: input.settings,
				gaps: [
					{
						kind: "environment_settings_write",
						name: "review.environment",
						note: error instanceof Error ? error.message : String(error),
					},
				],
				applied: [],
			}
		}
	}
	if (planning.autoPlan) {
		const detection = await detectCandidates(input, planning, deps)
		receipt.detectionCache = detection.cache
		receipt.detectionDigest = detection.digest
		receipt.gaps.push(...detection.gaps)
		const validated = await Promise.all(
			detection.candidates.map(async (candidate): Promise<ReviewEnvironmentPlannedCandidate> => {
				try {
					const located = await deps.locate(candidate.locateCommand, input.settings, input.signal)
					return validateReviewEnvironmentCandidate(
						{ ...candidate, path: located.path, resolvedExecutable: located.executable },
						input,
					)
				} catch (error) {
					return {
						...candidate,
						canonicalPath: "",
						probeStatus: candidate.probe ? "not-run" : "not-declared",
						status: "rejected",
						locateFailure: "command",
						note: `Locate ${JSON.stringify(candidate.locateCommand)} failed: ${error instanceof Error ? error.message : String(error)}`,
					}
				}
			}),
		)
		for (const candidate of validated) {
			if (candidate.status === "rejected") record(candidate)
			else if (approvedCandidate(candidate, input.settings, input.repository))
				record({ ...candidate, status: "already-approved" })
			else if (declinedCandidate(candidate, planning, input.repository)) {
				record({ ...candidate, status: "declined", note: "Previously declined for this repository and path." })
			} else record(candidate)
		}
	}
	const detected = receipt.candidates.filter((candidate) => candidate.status === "detected")
	const offered: ReviewEnvironmentPlannedCandidate[] = []
	if (input.interactive) {
		for (const candidate of detected) {
			const trialSettings = reviewEnvironmentWithCandidates(input.settings, input.repository, [candidate])
			try {
				const result = await deps.trial(candidate, trialSettings, input.signal)
				const updated: ReviewEnvironmentPlannedCandidate = {
					...candidate,
					probeStatus: candidate.probe ? (result.passed ? "passed" : "failed") : "not-declared",
					...(result.exitCode === undefined ? {} : { probeExitCode: result.exitCode }),
					note: result.note,
				}
				if (result.passed) offered.push(updated)
				else record({ ...updated, status: "rejected", note: `Trial probe failed: ${result.note}` })
			} catch (error) {
				record({
					...candidate,
					status: "rejected",
					note: `Trial probe failed: ${error instanceof Error ? error.message : String(error)}`,
				})
			}
		}
	} else {
		for (const candidate of detected)
			record({ ...candidate, status: "missing", note: "Non-interactive review does not request approvals." })
	}

	if (offered.length) {
		const answer = await deps.ask(offered, planning.questionTimeoutMs, input.signal).catch(() => undefined)
		if (answer === undefined) {
			for (const candidate of offered)
				record({ ...candidate, status: "timed-out", note: "Approval question timed out or was dismissed." })
		} else if (answer === "decline") {
			for (const candidate of offered) record({ ...candidate, status: "declined" })
			const persisted = await persist({
				repository: input.repository,
				allowed: [],
				declined: offered,
				settings: input.settings,
			})
			receipt.gaps.push(...persisted.gaps)
			return finish(input.settings)
		} else if (answer === "allow") {
			const persisted = await persist({
				repository: input.repository,
				allowed: offered,
				declined: [],
				settings: input.settings,
			})
			receipt.gaps.push(...persisted.gaps)
			const applied = offered.filter((candidate) => persisted.applied.includes(candidate.id))
			for (const candidate of offered) {
				record(
					persisted.applied.includes(candidate.id)
						? { ...candidate, status: "approved-now" }
						: {
								...candidate,
								status: "rejected",
								note: "The settings manager did not persist this approval; it was not enabled.",
							},
				)
			}
			return finish(reviewEnvironmentWithCandidates(persisted.settings, input.repository, applied))
		} else {
			for (const candidate of offered) record({ ...candidate, status: "this-review-only" })
			return finish(reviewEnvironmentWithCandidates(input.settings, input.repository, offered))
		}
	}
	return finish(input.settings)
}

export const REVIEW_ENVIRONMENT_PLANNING_TESTING = {
	automaticCandidateHomeViolation,
	baseSourcesDigest,
	approvedCandidate,
	declinedCandidate,
	credentialStore,
	contained,
}
