import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import { SINGLE_WORKSPACE } from "./start-remote-workspace.js"

const host = resolve(__dirname, "../../docs/prototypes/remote-workspace-host")

describe("browser host page", () => {
	it("offers V1 and V2 in the left navigation with separate saved defaults", () => {
		const html = readFileSync(resolve(host, "index.html"), "utf8")
		expect(html).toContain('data-version="v1"')
		expect(html).toContain('data-version="v2"')
		expect(html).toContain("Always local")
		expect(html).toContain("/api/ux")
		expect(html).toMatch(/\bv1-only\b/)
		expect(html).toMatch(/\bv2-only\b/)
		const server = readFileSync(resolve(host, "serve.mjs"), "utf8")
		expect(server).toContain("KIMCHI_REMOTE_PROTOTYPE_UX")
		expect(server).toContain('"/api/ux"')
		expect(server).toContain("version-scoped defaults")
	})

	it("labels the workspace-count control User has...", () => {
		expect(readFileSync(resolve(host, "index.html"), "utf8")).toContain("<legend>User has...</legend>")
	})

	it("keeps V1-only start-folder controls and no Local/Remote default picker", () => {
		const html = readFileSync(resolve(host, "index.html"), "utf8")
		expect(html).not.toContain("<legend>Local or remote as default?</legend>")
		expect(html).not.toContain('name="startLocation"')
		expect(html).not.toContain('id="location"')
		expect(html).toContain('id="startfolder" class="v1-only"')
	})

	it("lets the sidebar set workspace count (one / several / none), not pick a named workspace", () => {
		const html = readFileSync(resolve(host, "index.html"), "utf8")
		expect(html).toContain("Several workspaces")
		expect(html).toContain('name="accountWorkspaces" value="many"')
		expect(html).toContain("/remote-workspaces")
		expect(html).not.toContain("/remote-workspaces")
		expect(html).not.toContain("/remote-start")
		expect(html).not.toContain(SINGLE_WORKSPACE.workspaceName)
		expect(html).not.toContain("billing-webhooks")
		expect(html).not.toContain("legacy-sandbox")
		expect(html).not.toContain('name="workspace"')
	})

	it("points the spawned shell's kimchi at a sandbox preferences file, never the real config", () => {
		const server = readFileSync(resolve(host, "serve.mjs"), "utf8")
		expect(server).toContain("KIMCHI_REMOTE_PROTOTYPE_PREFS")
		expect(server).toContain("--check-origin")
		expect(server).toContain("KIMCHI_REMOTE_PROTOTYPE_ACCOUNT")
		expect(server).toContain("KIMCHI_REMOTE_PROTOTYPE_FOLDER")
		expect(server).toContain("KIMCHI_REMOTE_PROTOTYPE_STARTFOLDER")
		expect(server).toContain("KIMCHI_REMOTE_PROTOTYPE_UX")
	})

	it("has a Current folder toggle with a git and a not-git option", () => {
		const html = readFileSync(resolve(host, "index.html"), "utf8")
		expect(html).toContain('id="folder"')
		expect(html).toContain('name="folder" value="git"')
		expect(html).toContain('name="folder" value="not-git"')
		expect(html).toContain("starts in an empty folder")
		expect(readFileSync(resolve(host, "serve.mjs"), "utf8")).toContain('"/api/folder"')
	})

	it("has a Remote starts in toggle with a project and a home option, and an API for it", () => {
		const html = readFileSync(resolve(host, "index.html"), "utf8")
		expect(html).toContain('id="startfolder"')
		expect(html).toContain('name="startFolder" value="project"')
		expect(html).toContain('name="startFolder" value="home"')
		expect(readFileSync(resolve(host, "serve.mjs"), "utf8")).toContain('"/api/startfolder"')
	})
})
