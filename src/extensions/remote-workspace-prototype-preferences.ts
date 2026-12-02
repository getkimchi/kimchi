import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { getAgentConfigDir } from "../config.js"
import type { RemoteWorkspacePresentation } from "./remote-workspace-prototype-context.js"

export type WorkspaceStartLocation = "ask" | "local" | "remote"
export interface WorkspaceDefaultTarget extends RemoteWorkspacePresentation {
	pinned: boolean
}
export interface WorkspacePreferences {
	startLocation: WorkspaceStartLocation
	defaultWorkspace?: WorkspaceDefaultTarget
}

export const DEFAULT_WORKSPACE_PREFERENCES: WorkspacePreferences = { startLocation: "ask" }

let preferencesPathOverride: string | undefined

/** Lets the flow navigator replay scenarios without touching the user's saved defaults. */
export function setPreferencesPathOverride(filePath: string | undefined): void {
	preferencesPathOverride = filePath
}

/** Browser host page: points a spawned shell's kimchi at a sandbox file instead of the real config. */
export const PREFERENCES_PATH_ENV = "KIMCHI_REMOTE_PROTOTYPE_PREFS"

function preferencesPath(): string {
	return (
		preferencesPathOverride ||
		process.env[PREFERENCES_PATH_ENV] ||
		resolve(getAgentConfigDir(), "remote-workspace-preferences.json")
	)
}

function validTarget(value: unknown): WorkspaceDefaultTarget | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
	const target = value as Partial<WorkspaceDefaultTarget>
	if (
		typeof target.workspaceName !== "string" ||
		!target.workspaceName ||
		typeof target.templateName !== "string" ||
		!target.templateName ||
		typeof target.pinned !== "boolean"
	) {
		return undefined
	}
	return { workspaceName: target.workspaceName, templateName: target.templateName, pinned: target.pinned }
}

export function readWorkspacePreferences(filePath = preferencesPath()): WorkspacePreferences {
	try {
		if (!existsSync(filePath)) return DEFAULT_WORKSPACE_PREFERENCES
		const data: unknown = JSON.parse(readFileSync(filePath, "utf8"))
		if (!data || typeof data !== "object" || Array.isArray(data)) return DEFAULT_WORKSPACE_PREFERENCES
		const raw = data as { startLocation?: unknown; defaultWorkspace?: unknown }
		return {
			startLocation:
				raw.startLocation === "local" || raw.startLocation === "remote" || raw.startLocation === "ask"
					? raw.startLocation
					: "ask",
			defaultWorkspace: validTarget(raw.defaultWorkspace),
		}
	} catch {
		return DEFAULT_WORKSPACE_PREFERENCES
	}
}

export function updateWorkspacePreferences(
	changes: Partial<WorkspacePreferences>,
	filePath = preferencesPath(),
): WorkspacePreferences {
	const current = readWorkspacePreferences(filePath)
	const next: WorkspacePreferences = {
		startLocation: changes.startLocation ?? current.startLocation,
		defaultWorkspace: Object.hasOwn(changes, "defaultWorkspace") ? changes.defaultWorkspace : current.defaultWorkspace,
	}
	mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
	const tmpPath = `${filePath}.tmp`
	writeFileSync(tmpPath, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 })
	renameSync(tmpPath, filePath)
	return next
}

export function saveStartLocation(location: WorkspaceStartLocation, filePath?: string): WorkspacePreferences {
	return updateWorkspacePreferences({ startLocation: location }, filePath)
}

export function pinWorkspace(workspace: RemoteWorkspacePresentation, filePath?: string): WorkspacePreferences {
	return updateWorkspacePreferences(
		{ defaultWorkspace: { ...workspace, pinned: true }, startLocation: "remote" },
		filePath,
	)
}

export function rememberLastWorkspace(workspace: RemoteWorkspacePresentation, filePath?: string): WorkspacePreferences {
	return updateWorkspacePreferences({ defaultWorkspace: { ...workspace, pinned: false } }, filePath)
}

export function clearWorkspaceDefaults(filePath?: string): WorkspacePreferences {
	return updateWorkspacePreferences({ startLocation: "ask", defaultWorkspace: undefined }, filePath)
}
