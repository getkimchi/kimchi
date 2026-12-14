import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { getAgentDir } from "@earendil-works/pi-coding-agent"
import { lock } from "proper-lockfile"
import { z } from "zod"
import { readJson, writeJson } from "../../config/json.js"
import { isProjectScopeAllowed } from "../../project-scope-trust.js"
import {
	DEFAULT_CONFIG,
	PERMISSION_MODE_MIGRATION_KEY,
	PERMISSION_MODE_MIGRATION_VERSION,
	PERMISSION_MODES,
} from "./constants.js"
import type { PermissionMode, PermissionsConfig } from "./types.js"

const modeSchema = z.enum(PERMISSION_MODES)

const configSchema = z
	.object({
		defaultMode: modeSchema.optional(),
		allow: z.array(z.string()).optional(),
		deny: z.array(z.string()).optional(),
		classifierTimeoutMs: z.number().int().positive().optional(),
		classifierMaxTotalMs: z.number().int().positive().optional(),
	})
	.strict()

export interface LoadedConfig {
	config: PermissionsConfig
	allowBySource: { user: string[]; project: string[]; local: string[]; cli: string[] }
	denyBySource: { user: string[]; project: string[]; local: string[]; cli: string[] }
	paths: { user?: string; project?: string; local?: string; cliOverride?: string }
	/** Whether the effective defaultMode was explicitly present in its winning config file. */
	defaultModeConfigured?: boolean
	/** Which file supplied the effective defaultMode; "builtin" when none did. */
	defaultModeSource?: "cli" | "local" | "project" | "user" | "builtin"
	/** A file that failed to load above any file setting defaultMode: it forces "default". */
	brokenModeFile?: string
}

export interface LoadConfigOptions {
	cwd: string
	cliConfigPath?: string
	cliAllow?: string[]
	cliDeny?: string[]
}

const PROJECT_CONFIG_SUFFIX = join(".kimchi", "permissions.json")
const LOCAL_CONFIG_SUFFIX = join(".kimchi", "permissions.local.json")

/** Parsed, schema-valid content of a permissions.json file, with every key optional (sparse). */
type SparsePermissionsConfig = {
	defaultMode?: PermissionMode
	allow?: string[]
	deny?: string[]
	classifierTimeoutMs?: number
	classifierMaxTotalMs?: number
}

function readConfigFile(path: string): { data: SparsePermissionsConfig | null; error?: string } {
	if (!existsSync(path)) return { data: null }
	try {
		const raw = readFileSync(path, "utf-8")
		const parsed = JSON.parse(raw)
		const validated = configSchema.safeParse(parsed)
		if (!validated.success) {
			return { data: null, error: `${path}: ${validated.error.message}` }
		}
		// Sparse by design: an omitted key (e.g. defaultMode in a sparse local
		// file) must stay absent so it cannot mask an explicitly set value in a
		// lower-precedence layer.
		return { data: validated.data }
	} catch (err) {
		return { data: null, error: `${path}: ${(err as Error).message}` }
	}
}

export function loadConfig(options: LoadConfigOptions): { loaded: LoadedConfig; errors: string[] } {
	const errors: string[] = []

	const userPath = userConfigPath()
	const userRead = readConfigFile(userPath)
	if (userRead.error) errors.push(userRead.error)

	// Project and local files are gated on project trust: an untrusted repo's
	// .kimchi/permissions.json must not relax the permission layer (allow
	// rules, defaultMode) until the folder is trusted.
	const projectScopeAllowed = isProjectScopeAllowed(options.cwd)
	const projectPath = resolve(options.cwd, PROJECT_CONFIG_SUFFIX)
	const projectRead = projectScopeAllowed ? readConfigFile(projectPath) : { data: null }
	if (projectRead.error) errors.push(projectRead.error)

	const localPath = resolve(options.cwd, LOCAL_CONFIG_SUFFIX)
	const localRead = projectScopeAllowed ? readConfigFile(localPath) : { data: null }
	if (localRead.error) errors.push(localRead.error)

	const cliPath = options.cliConfigPath
	const cliRead = cliPath ? readConfigFile(resolve(cliPath)) : { data: null }
	if (cliRead.error) errors.push(cliRead.error)

	let effective: PermissionsConfig
	let defaultModeConfigured: boolean
	let defaultModeSource: LoadedConfig["defaultModeSource"]
	let brokenModeFile: string | undefined
	if (cliRead.data) {
		// A CLI override replaces the merged settings entirely: keys it omits
		// fall back to the built-in defaults, never to user/project/local files.
		effective = {
			defaultMode: cliRead.data.defaultMode ?? DEFAULT_CONFIG.defaultMode,
			allow: cliRead.data.allow ?? [],
			deny: cliRead.data.deny ?? [],
			classifierTimeoutMs: cliRead.data.classifierTimeoutMs ?? DEFAULT_CONFIG.classifierTimeoutMs,
			classifierMaxTotalMs: cliRead.data.classifierMaxTotalMs ?? DEFAULT_CONFIG.classifierMaxTotalMs,
		}
		defaultModeConfigured = cliRead.data.defaultMode !== undefined
		defaultModeSource = defaultModeConfigured ? "cli" : "builtin"
	} else {
		const user = userRead.data
		const project = projectRead.data
		const local = localRead.data
		// Sparse merge, walked from the highest precedence down: an omitted
		// defaultMode in a higher file does not mask an explicit value below it.
		// A file that failed to load (bad JSON, schema error, unreadable) before
		// a mode was found may have held the effective mode, so the prompting
		// "default" applies instead of a lower file's mode or the built-in auto:
		// a typo never silently loosens the mode. That covers a broken
		// --permissions-config file, which would otherwise have replaced them all.
		let winning: { mode: PermissionMode; source: "local" | "project" | "user" } | undefined
		brokenModeFile = cliRead.error !== undefined && cliPath ? resolve(cliPath) : undefined
		if (!brokenModeFile) {
			for (const [source, read, path] of [
				["local", localRead, localPath],
				["project", projectRead, projectPath],
				["user", userRead, userPath],
			] as const) {
				if (read.error !== undefined) {
					brokenModeFile = path
					break
				}
				if (read.data?.defaultMode !== undefined) {
					winning = { mode: read.data.defaultMode, source }
					break
				}
			}
		}
		effective = {
			defaultMode: winning?.mode ?? (brokenModeFile ? "default" : DEFAULT_CONFIG.defaultMode),
			allow: [...(user?.allow ?? []), ...(project?.allow ?? []), ...(local?.allow ?? [])],
			deny: [...(user?.deny ?? []), ...(project?.deny ?? []), ...(local?.deny ?? [])],
			classifierTimeoutMs:
				local?.classifierTimeoutMs ??
				project?.classifierTimeoutMs ??
				user?.classifierTimeoutMs ??
				DEFAULT_CONFIG.classifierTimeoutMs,
			classifierMaxTotalMs:
				local?.classifierMaxTotalMs ??
				project?.classifierMaxTotalMs ??
				user?.classifierMaxTotalMs ??
				DEFAULT_CONFIG.classifierMaxTotalMs,
		}
		defaultModeConfigured = winning !== undefined
		defaultModeSource = winning?.source ?? "builtin"
	}

	const loaded: LoadedConfig = {
		config: effective,
		defaultModeConfigured,
		defaultModeSource,
		brokenModeFile,
		allowBySource: {
			user: userRead.data?.allow ?? [],
			project: projectRead.data?.allow ?? [],
			local: localRead.data?.allow ?? [],
			cli: options.cliAllow ?? [],
		},
		denyBySource: {
			user: userRead.data?.deny ?? [],
			project: projectRead.data?.deny ?? [],
			local: localRead.data?.deny ?? [],
			cli: options.cliDeny ?? [],
		},
		paths: {
			user: userRead.data ? userPath : undefined,
			project: projectRead.data ? projectPath : undefined,
			local: localRead.data ? localPath : undefined,
			cliOverride: cliRead.data && cliPath ? resolve(cliPath) : undefined,
		},
	}

	return { loaded, errors }
}

export function userConfigPath(): string {
	return resolve(getAgentDir(), "permissions.json")
}

export function projectConfigPath(cwd: string): string {
	return resolve(cwd, PROJECT_CONFIG_SUFFIX)
}

/** Serialize a permissions.json the same way every writer does. */
function serializeConfig(data: Record<string, unknown>): string {
	return `${JSON.stringify(data, null, 2)}\n`
}

/** Refuses an update: the file is left unchanged and the message says why. */
export class ConfigUpdateRefused extends Error {}

/** The message for a failed config update: a refusal already names its file. */
function configUpdateError(path: string, err: unknown): string {
	return err instanceof ConfigUpdateRefused ? err.message : `${path}: ${(err as Error).message}`
}

/** In-process write order per config file: each update starts after the previous one settled. */
const pendingWrites = new Map<string, Promise<unknown>>()

/** Resolves once every config write queued in this process has settled (on shutdown, and in tests). */
export async function whenConfigWritesSettled(): Promise<void> {
	await Promise.allSettled([...pendingWrites.values()])
}

/**
 * Read-modify-write one permissions.json, safely against every other writer:
 *
 * - In this process, updates to the same file run one at a time, in call
 *   order, so the last change the user made is the last one written.
 * - Across Kimchi processes, a lock (proper-lockfile, `<file>.lock`) held
 *   from the read to the rename keeps two sessions from losing each other's
 *   updates. Waiting for it is asynchronous: the main thread never blocks.
 * - The write is a same-directory temp file + rename, so a failed write
 *   never truncates the previous config.
 * - A symlinked file (dotfile managers) is updated at its target, so the
 *   link survives.
 *
 * `update` gets the parsed file (undefined when it does not exist) and
 * returns the next content, or undefined to write nothing; it throws
 * ConfigUpdateRefused to refuse. Unparseable JSON, a non-object, and a
 * result that would not pass the schema are refused too. Resolves true when
 * the file was written.
 */
function updateConfigFile(
	path: string,
	update: (existing: Record<string, unknown> | undefined) => Record<string, unknown> | undefined,
): Promise<boolean> {
	let target = path
	try {
		target = realpathSync(path)
	} catch {
		// No file yet (or a dangling link): it is created at the given path.
	}
	const previous = pendingWrites.get(target) ?? Promise.resolve()
	const next = previous.catch(() => undefined).then(() => lockedUpdate(path, target, update))
	pendingWrites.set(target, next)
	void next
		.finally(() => {
			if (pendingWrites.get(target) === next) pendingWrites.delete(target)
		})
		.catch(() => undefined)
	return next
}

async function lockedUpdate(
	path: string,
	target: string,
	update: (existing: Record<string, unknown> | undefined) => Record<string, unknown> | undefined,
): Promise<boolean> {
	mkdirSync(dirname(target), { recursive: true })
	const release = await lock(target, {
		realpath: false,
		retries: { retries: 40, minTimeout: 10, maxTimeout: 100 },
		// A config write takes milliseconds; if the lock is ever reported
		// compromised, the atomic rename still keeps the file whole.
		onCompromised: () => undefined,
	})
	try {
		let existing: Record<string, unknown> | undefined
		if (existsSync(target)) {
			let parsed: unknown
			try {
				parsed = JSON.parse(readFileSync(target, "utf-8"))
			} catch (err) {
				throw new ConfigUpdateRefused(`${path}: ${(err as Error).message} — left unchanged`)
			}
			if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
				throw new ConfigUpdateRefused(`${path}: not a JSON object — left unchanged`)
			}
			existing = parsed as Record<string, unknown>
		}
		const result = update(existing)
		if (result === undefined) return false
		const validated = configSchema.safeParse(result)
		if (!validated.success) {
			const issue = validated.error.issues[0]
			const where = issue.path.length > 0 ? issue.path.join(".") : "file"
			throw new ConfigUpdateRefused(`${path}: would be invalid (${where}: ${issue.message}) — left unchanged`)
		}
		const tmp = `${target}.${process.pid}.${randomUUID()}.tmp`
		try {
			writeFileSync(tmp, serializeConfig(validated.data), { encoding: "utf-8", mode: 0o600 })
			renameSync(tmp, target)
		} finally {
			rmSync(tmp, { force: true })
		}
		return true
	} finally {
		await release()
	}
}

/** Parse an existing file as a valid permission config, or refuse the update. */
function requireValidConfig(path: string, existing: Record<string, unknown> | undefined): SparsePermissionsConfig {
	if (existing === undefined) return {}
	const validated = configSchema.safeParse(existing)
	if (!validated.success) {
		throw new ConfigUpdateRefused(`${path}: invalid permission config (${validated.error.message}) — left unchanged`)
	}
	return validated.data
}

/**
 * Add allow/deny rules to a permissions.json. Sparse by design: only keys
 * the file already holds, plus the rule lists, are written back, so saving
 * rules never fabricates an explicit defaultMode the user never chose. An
 * invalid file is refused (ConfigUpdateRefused) instead of being replaced
 * by just the new rules.
 */
export async function appendToConfig(path: string, toAdd: { allow?: string[]; deny?: string[] }): Promise<string> {
	await updateConfigFile(path, (raw) => {
		const existing = requireValidConfig(path, raw)
		const allow = dedupe([...(existing.allow ?? []), ...(toAdd.allow ?? [])])
		const deny = dedupe([...(existing.deny ?? []), ...(toAdd.deny ?? [])])
		const merged: SparsePermissionsConfig = { ...existing }
		// Only keys with content (or already present in the file) are written,
		// so a rule-only save adds no empty siblings to a fresh config.
		if (allow.length > 0 || existing.allow !== undefined) merged.allow = allow
		if (deny.length > 0 || existing.deny !== undefined) merged.deny = deny
		return merged
	})
	return path
}

function dedupe(items: string[]): string[] {
	return Array.from(new Set(items.map((s) => s.trim()).filter(Boolean)))
}

export interface WriteDefaultModeResult {
	/** User config file the mode belongs to. */
	path: string
	/** True when `defaultMode` was written; false when the write was skipped. */
	written: boolean
	/** Why a write was skipped or failed — surfaced to the user by callers. */
	error?: string
}

/**
 * Persist a user-chosen permission mode as the sticky `defaultMode` in the
 * user's global permissions.json, so it survives restarts and new sessions.
 *
 * The merge preserves every other valid key the file holds (allow/deny
 * rules, classifier budgets). Unknown or invalid
 * sibling keys refuse the write instead of silently invalidating the file,
 * while an old invalid `defaultMode` is repaired by the new valid mode. An
 * unparseable file is never overwritten. Never rejects.
 */
export async function writeDefaultModeToUserConfig(mode: PermissionMode): Promise<WriteDefaultModeResult> {
	const path = userConfigPath()
	try {
		await updateConfigFile(path, (existing) => ({ ...existing, defaultMode: mode }))
		return { path, written: true }
	} catch (err) {
		return {
			path,
			written: false,
			error: configUpdateError(path, err),
		}
	}
}

/** The defaultMode the user's global permissions.json sets, if it is readable and sets one. */
export function readUserDefaultMode(): PermissionMode | undefined {
	return readConfigFile(userConfigPath()).data?.defaultMode
}

export type PermissionModeMigrationResult =
	| { ok: true; removedLegacyDefault: boolean; path: string }
	| { ok: false; error: string; path: string }

/** Set when this process's startup migration moved an existing install to auto; consumed once by the first session. */
let legacyDefaultNoticePending = false

/**
 * Whether the startup migration just moved the user off the legacy "default"
 * built-in mode: an existing install whose global permissions.json chose no
 * other mode (no file, no defaultMode, or the removed "default"). True at
 * most once per process, so exactly one session tells the user.
 */
export function takeLegacyDefaultMigrationNotice(): boolean {
	const pending = legacyDefaultNoticePending
	legacyDefaultNoticePending = false
	return pending
}

/**
 * One-time startup migration to the auto built-in default, shared by every
 * surface (TUI and ACP run through the same cli.ts startup path).
 *
 * Kimchi's built-in mode used to be "default", and saving allow/deny rules
 * baked `defaultMode: "default"` into the user's permissions.json, so that
 * value is not necessarily the user's choice. Remove it once; any other mode
 * is the user's and stays. The marker lives in the harness settings.json, not
 * in permissions.json, whose strict schema would make older Kimchi builds
 * reject the whole file (rules included) after a downgrade. A fresh install
 * has no settings.json yet: the first-run settings seeding writes the marker.
 *
 * Runs under the same lock as every other permissions.json writer, so a mode
 * another session saves concurrently is never lost. An unreadable or invalid
 * file is refused, never replaced, and the marker is left unset so the next
 * start retries. Never rejects.
 *
 * Every existing install that did not choose plan, auto or yolo in its global
 * file is told once: most never had a permissions.json, and their starting
 * mode changes too. A fresh install (no settings.json yet) has nothing to be
 * told.
 */
export async function runPermissionModeMigration(): Promise<PermissionModeMigrationResult> {
	const path = userConfigPath()
	const settingsPath = join(getAgentDir(), "settings.json")
	const settingsExist = existsSync(settingsPath)
	try {
		if (settingsExist && PERMISSION_MODE_MIGRATION_KEY in readJson(settingsPath)) {
			return { ok: true, removedLegacyDefault: false, path }
		}
	} catch (err) {
		return { ok: false, error: `${settingsPath}: ${(err as Error).message}`, path }
	}
	try {
		let removedLegacyDefault = false
		let choseOtherMode = false
		if (existsSync(path)) {
			await updateConfigFile(path, (raw) => {
				const existing: Record<string, unknown> = { ...requireValidConfig(path, raw) }
				choseOtherMode = existing.defaultMode !== undefined && existing.defaultMode !== "default"
				if (existing.defaultMode !== "default") return undefined
				// biome-ignore lint/performance/noDelete: the key must be absent from the written file, not undefined
				delete existing.defaultMode
				removedLegacyDefault = true
				return existing
			})
		}
		if (settingsExist) {
			// Write through a symlinked settings.json (dotfiles) to its target:
			// renaming over the link itself would replace it with a plain file.
			const settingsTarget = realpathSync(settingsPath)
			writeJson(settingsTarget, {
				...readJson(settingsTarget),
				[PERMISSION_MODE_MIGRATION_KEY]: PERMISSION_MODE_MIGRATION_VERSION,
			})
		}
		if (settingsExist && !choseOtherMode) legacyDefaultNoticePending = true
		return { ok: true, removedLegacyDefault, path }
	} catch (err) {
		return {
			ok: false,
			error: configUpdateError(path, err),
			path,
		}
	}
}
