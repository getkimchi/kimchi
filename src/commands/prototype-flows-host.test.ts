import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import { EXISTING_WORKSPACES } from "./start-remote-workspace.js"

const host = resolve(__dirname, "../../docs/prototypes/remote-workspace-host")

describe("browser host page", () => {
	it("labels the workspace-count control User has...", () => {
		expect(readFileSync(resolve(host, "index.html"), "utf8")).toContain("<legend>User has...</legend>")
	})


	it("labels the first control Local or remote as default with not-chosen-yet, Local and Remote", () => {
		const html = readFileSync(resolve(host, "index.html"), "utf8")
		expect(html).toContain("<legend>Local or remote as default?</legend>")
		expect(html).toContain('name="startLocation" value="ask"><span>Not chosen yet</span>')
		expect(html).toContain('name="startLocation" value="local"><span>Local</span>')
		expect(html).toContain('name="startLocation" value="remote"><span>Remote</span>')
	})

	it("does not let the sidebar pick a workspace: Kimchi owns that choice", () => {
		const html = readFileSync(resolve(host, "index.html"), "utf8")
		for (const workspace of EXISTING_WORKSPACES) expect(html).not.toContain(workspace.workspaceName)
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
