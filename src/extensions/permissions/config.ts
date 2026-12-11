import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { getAgentDir } from "@earendil-works/pi-coding-agent"
import { lockSync } from "proper-lockfile"
import { z } from "zod"
import { isProjectScopeAllowed } from "../../project-scope-trust.js"
import { DEFAULT_CONFIG, PERMISSION_MODES } from "./constants.js"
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
}

export interface LoadConfigOptions {
	cwd: string
	cliConfigPath?: string
	cliAllow?: string[]
	cliDeny?: string[]
}

const PROJECT_CONFIG_SUFFIX = join(".kimchi", "permissions.json")
const LOCAL_CONFIG_SUFFIX = join(".kimchi", "permissions.local.json")

function readConfigFile(path: string): {
	data: PermissionsConfig | null
	/** Preserve omission so a sparse higher-priority file does not override an inherited mode or budget. */
	defaultMode?: PermissionMode
	classifierMaxTotalMs?: number
	defaultModeConfigured?: boolean
	error?: string
} {
	if (!existsSync(path)) return { data: null }
	try {
		const raw = readFileSync(path, "utf-8")
		const parsed = JSON.parse(raw)
		const validated = configSchema.safeParse(parsed)
		if (!validated.success) {
			return { data: null, error: `${path}: ${validated.error.message}` }
		}
		return {
			defaultMode: validated.data.defaultMode,
			classifierMaxTotalMs: validated.data.classifierMaxTotalMs,
			defaultModeConfigured: validated.data.defaultMode !== undefined,
			data: {
				defaultMode: validated.data.defaultMode ?? DEFAULT_CONFIG.defaultMode,
				allow: validated.data.allow ?? [],
				deny: validated.data.deny ?? [],
				classifierTimeoutMs: validated.data.classifierTimeoutMs ?? DEFAULT_CONFIG.classifierTimeoutMs,
				classifierMaxTotalMs: validated.data.classifierMaxTotalMs ?? DEFAULT_CONFIG.classifierMaxTotalMs,
			},
		}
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
	const projectRead = projectScopeAllowed ? readConfigFile(projectPath) : { data: null, defaultMode: undefined }
	if (projectRead.error) errors.push(projectRead.error)

	const localPath = resolve(options.cwd, LOCAL_CONFIG_SUFFIX)
	const localRead = projectScopeAllowed ? readConfigFile(localPath) : { data: null, defaultMode: undefined }
	if (localRead.error) errors.push(localRead.error)

	const cliPath = options.cliConfigPath
	const cliRead = cliPath ? readConfigFile(resolve(cliPath)) : { data: null, defaultMode: undefined }
	if (cliRead.error) errors.push(cliRead.error)

	let effective: PermissionsConfig
	if (cliRead.data) {
		effective = cliRead.data
	} else {
		const user = userRead.data ?? DEFAULT_CONFIG
		const project = projectRead.data
		const local = localRead.data
		// A layer that failed to read (malformed JSON, schema error, unreadable
		// file) must not silently upgrade the no-mode fallback to Auto. With no
		// explicit mode from any valid layer, fail closed to the prompting
		// default; an explicit mode from a valid layer is still honored.
		const configLoadFailed = Boolean(userRead.error ?? projectRead.error ?? localRead.error ?? cliRead.error)
		const noModeFallback = configLoadFailed ? "default" : DEFAULT_CONFIG.defaultMode
		effective = {
			defaultMode: localRead.defaultMode ?? projectRead.defaultMode ?? userRead.defaultMode ?? noModeFallback,
			allow: [...user.allow, ...(project?.allow ?? []), ...(local?.allow ?? [])],
			deny: [...user.deny, ...(project?.deny ?? []), ...(local?.deny ?? [])],
			classifierTimeoutMs: local?.classifierTimeoutMs ?? project?.classifierTimeoutMs ?? user.classifierTimeoutMs,
			classifierMaxTotalMs:
				localRead.classifierMaxTotalMs ?? projectRead.classifierMaxTotalMs ?? user.classifierMaxTotalMs,
		}
	}

	const defaultModeConfigured = cliRead.data
		? cliRead.defaultModeConfigured
		: (localRead.defaultMode ?? projectRead.defaultMode ?? userRead.defaultMode) !== undefined

	const loaded: LoadedConfig = {
		config: effective,
		defaultModeConfigured: defaultModeConfigured === true,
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

type StoredConfig = z.infer<typeof configSchema>

const lockWaitArray = new Int32Array(new SharedArrayBuffer(4))

function acquireConfigLock(path: string): () => void {
	const deadline = Date.now() + 2000
	for (;;) {
		try {
			return lockSync(path, { realpath: false })
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ELOCKED" || Date.now() >= deadline) throw error
			// lockSync has no retry support. Preserve the synchronous config API
			// while waiting briefly for another process's small update to finish.
			// Expected value 0 matches the initialized slot; the old 3-arg call
			// compared against 10 and returned immediately, so the retry loop
			// spun without sleeping.
			Atomics.wait(lockWaitArray, 0, 0, 10)
		}
	}
}

function updateConfig(path: string, update: (existing: StoredConfig) => StoredConfig): string {
	mkdirSync(dirname(path), { recursive: true })
	// Dotfile managers often make permissions.json a symlink, and the base
	// writeFileSync wrote through the link. The atomic rename replaces the
	// directory entry, so canonicalize first and update the link's target;
	// the supplied path is only kept for files that do not exist yet.
	let targetPath = path
	try {
		targetPath = realpathSync(path)
	} catch {
		// No existing file (or dangling link) — the rename below creates a
		// regular file at the supplied path.
	}
	const release = acquireConfigLock(targetPath)
	try {
		let existing: StoredConfig = {}
		if (existsSync(targetPath)) {
			try {
				const parsed = JSON.parse(readFileSync(targetPath, "utf-8"))
				const validated = configSchema.safeParse(parsed)
				if (!validated.success) throw new Error(validated.error.message)
				existing = validated.data
			} catch (error) {
				throw new Error(`Cannot update ${path}: ${(error as Error).message}`)
			}
		}

		const temporaryPath = `${targetPath}.${process.pid}.${randomUUID()}.tmp`
		try {
			writeFileSync(temporaryPath, `${JSON.stringify(update(existing), null, 2)}\n`, {
				encoding: "utf-8",
				mode: 0o600,
			})
			renameSync(temporaryPath, targetPath)
		} finally {
			if (existsSync(temporaryPath)) rmSync(temporaryPath, { force: true })
		}
		return path
	} finally {
		release()
	}
}

export function saveDefaultMode(path: string, mode: PermissionMode): string {
	return updateConfig(path, (existing) => ({ ...existing, defaultMode: mode }))
}

export function appendToConfig(path: string, toAdd: { allow?: string[]; deny?: string[] }): string {
	return updateConfig(path, (existing) => ({
		...existing,
		allow: dedupe([...(existing.allow ?? []), ...(toAdd.allow ?? [])]),
		deny: dedupe([...(existing.deny ?? []), ...(toAdd.deny ?? [])]),
	}))
}

function dedupe(items: string[]): string[] {
	return Array.from(new Set(items.map((s) => s.trim()).filter(Boolean)))
}
