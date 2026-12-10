import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
	clearWorkspaceDefaults,
	PREFERENCES_PATH_ENV,
	pinWorkspace,
	readWorkspacePreferences,
	rememberLastWorkspace,
	saveStartLocation,
	updateWorkspacePreferences,
} from "./remote-workspace-prototype-preferences.js"

function tempFile(): string {
	return join(mkdtempSync(join(tmpdir(), "workspace-prefs-")), "preferences.json")
}

describe("remote workspace preferences", () => {
	const cleanup = new Set<string>()
	afterEach(() => {
		for (const dir of cleanup) rmSync(dir, { recursive: true, force: true })
		cleanup.clear()
	})
	function file(): string {
		const path = tempFile()
		cleanup.add(path.slice(0, path.lastIndexOf("/preferences.json")))
		return path
	}

	it("reads and writes the file named by the host-page env var instead of the real config", () => {
		const path = file()
		vi.stubEnv(PREFERENCES_PATH_ENV, path)
		try {
			saveStartLocation("local")
			expect(readWorkspacePreferences()).toEqual({ startLocation: "local" })
			expect(readWorkspacePreferences(path)).toEqual({ startLocation: "local" })
		} finally {
			vi.unstubAllEnvs()
		}
	})

	it("starts with Ask when no preference exists", () => {
		expect(readWorkspacePreferences(file())).toEqual({ startLocation: "ask" })
	})

	it("round-trips a remote location and pinned workspace", () => {
		const path = file()
		saveStartLocation("remote", path)
		pinWorkspace({ workspaceName: "storefront-redesign", templateName: "team-frontend" }, path)
		expect(readWorkspacePreferences(path)).toEqual({
			startLocation: "remote",
			defaultWorkspace: { workspaceName: "storefront-redesign", templateName: "team-frontend", pinned: true },
		})
	})

	it("keeps a local override without forgetting the selected workspace", () => {
		const path = file()
		pinWorkspace({ workspaceName: "storefront-redesign", templateName: "team-frontend" }, path)
		saveStartLocation("local", path)
		expect(readWorkspacePreferences(path).startLocation).toBe("local")
		expect(readWorkspacePreferences(path).defaultWorkspace?.workspaceName).toBe("storefront-redesign")
	})

	it("updates a last-used workspace independently of pinning", () => {
		const path = file()
		rememberLastWorkspace({ workspaceName: "storefront-redesign", templateName: "team-frontend" }, path)
		rememberLastWorkspace({ workspaceName: "billing-webhooks", templateName: "team-backend" }, path)
		expect(readWorkspacePreferences(path).defaultWorkspace).toEqual({
			workspaceName: "billing-webhooks",
			templateName: "team-backend",
			pinned: false,
		})
	})

	it("recovers from corrupt JSON and clears defaults explicitly", () => {
		const path = file()
		expect(readWorkspacePreferences(path).startLocation).toBe("ask")
		writeFileSync(path, "{not valid json")
		expect(readWorkspacePreferences(path).startLocation).toBe("ask")
		pinWorkspace({ workspaceName: "storefront-redesign", templateName: "team-frontend" }, path)
		clearWorkspaceDefaults(path)
		expect(readWorkspacePreferences(path)).toEqual({ startLocation: "ask", defaultWorkspace: undefined })
	})

	it("drops invalid target metadata without guessing a replacement", () => {
		const path = file()
		updateWorkspacePreferences({ defaultWorkspace: { workspaceName: "", templateName: "", pinned: false } }, path)
		expect(readWorkspacePreferences(path).defaultWorkspace).toBeUndefined()
	})
})
