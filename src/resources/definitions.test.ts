import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { FERMENT_V2_RESOURCE_ID } from "../extensions/ferment-v2/constants.js"
import { getResourceDefinitions } from "./definitions.js"

let dir: string
let oldHome: string | undefined
let oldCwd: string

describe("resource definitions", () => {
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "kimchi-resource-defs-"))
		oldHome = process.env.HOME
		oldCwd = process.cwd()
		process.env.HOME = join(dir, "home")
		process.chdir(join(dir))
	})

	afterEach(() => {
		process.chdir(oldCwd)
		if (oldHome === undefined) {
			delete process.env.HOME
		} else {
			process.env.HOME = oldHome
		}
		rmSync(dir, { recursive: true, force: true })
	})

	it("surfaces Claude Code hooks as individual hook resources", () => {
		mkdirSync(join(dir, ".claude"), { recursive: true })
		writeJson(join(dir, "home", ".claude", "settings.json"), {
			hooks: {
				SessionStart: [{ hooks: [{ type: "command", command: "load-context" }] }],
				PreToolUse: [{ matcher: "Write|Edit", hooks: [{ type: "command", command: "file-policy" }] }],
			},
		})

		const resources = getResourceDefinitions()
		const hookResources = resources.filter((resource) => resource.kind === "hooks")
		const extensionResources = resources
			.filter((resource) => resource.kind === "extensions")
			.map((resource) => resource.id)

		expect(hookResources.map((resource) => resource.id)).toContain("hooks.claude-code.user.session-start.0")
		expect(resources.find((resource) => resource.id === "hooks.claude-code.user.session-start.0")).toMatchObject({
			label: "Claude Code: SessionStart #0",
			description: expect.stringContaining("User Claude Code SessionStart hook"),
			defaultEnabled: true,
		})
		expect(resources.find((resource) => resource.id === "hooks.claude-code.user.pre-tool-use.0")).toMatchObject({
			label: "Claude Code: PreToolUse Write|Edit",
			description: expect.stringContaining("Matcher: Write|Edit."),
			defaultEnabled: true,
		})
		expect(extensionResources).toContain("extensions.claude-code-hook-adapter")
		expect(extensionResources).toContain("extensions.claude-code-skills")
		expect(extensionResources).toContain("extensions.pi-package-lookup")
		expect(resources.find((resource) => resource.id === "extensions.claude-code-hook-adapter")).toMatchObject({
			defaultEnabled: false,
			restartRequired: true,
		})
		expect(resources.find((resource) => resource.id === "extensions.claude-code-skills")).toMatchObject({
			defaultEnabled: false,
			restartRequired: true,
		})
		expect(resources.find((resource) => resource.id === "extensions.pi-package-lookup")).toMatchObject({
			defaultEnabled: false,
			restartRequired: true,
		})
	})

	it("registers Claude Code global instructions as an extension, on by default", () => {
		const resource = getResourceDefinitions().find((r) => r.id === "extensions.claude-code-instructions")
		expect(resource).toMatchObject({
			kind: "extensions",
			label: "Claude Code global instructions",
			defaultEnabled: true,
			restartRequired: true,
			description: expect.stringContaining("~/.claude/CLAUDE.md"),
		})
	})

	it("registers bash-tool-guard as a toggleable extension", () => {
		const resources = getResourceDefinitions()
		const resource = resources.find((r) => r.id === "extensions.bash-tool-guard")
		expect(resource).toMatchObject({
			kind: "extensions",
			label: "Bash-tool guard",
			defaultEnabled: true,
			description: expect.stringContaining("Steer the LLM away from backgrounding processes"),
		})
		// The toggle only stops runtime guard messages — the prompt-level
		// preference stays on regardless.
		expect(resource?.description).toContain("core prompt continues to prefer dedicated read/edit/write tools")
		// Toggling is dynamic — the tool_call handler consults
		// isResourceEnabled on every bash call, so no restart is
		// required when the user flips the /resources toggle.
		expect(resource?.restartRequired).toBeFalsy()
	})

	it("registers LSP and DAP as default-on, restart-gated extensions", () => {
		const resources = getResourceDefinitions()
		expect(resources.find((resource) => resource.id === "extensions.lsp")).toMatchObject({
			kind: "extensions",
			defaultEnabled: true,
			restartRequired: true,
		})
		expect(resources.find((resource) => resource.id === "extensions.dap")).toMatchObject({
			kind: "extensions",
			defaultEnabled: true,
			restartRequired: true,
		})
	})

	it("maps extensions.ferment to Ferment V2, on by default and not experimental", () => {
		const resource = getResourceDefinitions().find((candidate) => candidate.id === FERMENT_V2_RESOURCE_ID)
		expect(resource?.id).toBe("extensions.ferment")
		expect(resource).toMatchObject({
			kind: "extensions",
			label: "Ferment",
			defaultEnabled: true,
			restartRequired: true,
		})
		expect(resource?.experimental).toBeFalsy()
	})

	it("registers extensions.ferment-legacy as experimental and off", () => {
		expect(getResourceDefinitions().find((resource) => resource.id === "extensions.ferment-legacy")).toMatchObject({
			kind: "extensions",
			experimental: true,
			label: "Ferment (legacy)",
			defaultEnabled: false,
			restartRequired: true,
		})
	})

	it("keeps the retired extensions.ferment-v2 id unregistered so old overrides are inert", () => {
		expect(getResourceDefinitions().some((candidate) => candidate.id === "extensions.ferment-v2")).toBe(false)
	})

	it("has exactly one definition with id extensions.ferment", () => {
		expect(getResourceDefinitions().filter((candidate) => candidate.id === "extensions.ferment")).toHaveLength(1)
	})

	it('registers the side chat "Add to side chat" button as a default-off extension resource', () => {
		const resource = getResourceDefinitions().find((candidate) => candidate.id === "extensions.side-chat-pill")
		expect(resource).toMatchObject({
			kind: "extensions",
			label: 'Side chat "Add to side chat" button',
			defaultEnabled: false,
			restartRequired: true,
		})
		expect(resource?.experimental).not.toBe(true)
	})

	it("keeps the retired extensions.side-chat id unregistered so old overrides are inert", () => {
		// The rename to extensions.side-chat-pill is the migration that makes the
		// default-off flip effective: previously-persisted `extensions.side-chat`
		// overrides must not find a definition (or a gate) under that id again.
		expect(getResourceDefinitions().some((candidate) => candidate.id === "extensions.side-chat")).toBe(false)
	})

	it("registers PII redaction as a default-off extension resource", () => {
		expect(getResourceDefinitions().find((resource) => resource.id === "extensions.pii-redaction")).toMatchObject({
			kind: "extensions",
			label: "PII redaction",
			defaultEnabled: false,
			restartRequired: true,
		})
	})

	it("registers Kimchi Workflows as a default-off built-in extension", () => {
		const resource = getResourceDefinitions().find((candidate) => candidate.id === "extensions.workflows")

		expect(resource).toMatchObject({
			kind: "extensions",
			label: "Kimchi Workflows",
			defaultEnabled: false,
			restartRequired: true,
			description: expect.stringContaining("/workflow"),
		})
	})

	it("registers agent rules as a default-on, restart-gated extension", () => {
		const resource = getResourceDefinitions().find((candidate) => candidate.id === "extensions.agents-rules")

		expect(resource).toMatchObject({
			kind: "extensions",
			label: "Agent rules",
			defaultEnabled: true,
			restartRequired: true,
			description: expect.stringContaining(".agents/rules"),
		})
	})

	it("declares every literal resource id cli.ts gates an extension on", () => {
		const cli = readFileSync(join(__dirname, "..", "cli.ts"), "utf-8")
		const ids = cli
			.split('id: "')
			.slice(1)
			.map((part) => part.slice(0, part.indexOf('"')))
		const declared = new Set(getResourceDefinitions().map((resource) => resource.id))
		// Its id starts on its own line, the case a narrower scan would miss.
		expect(ids).toContain("extensions.skills-manager")
		expect(ids.filter((id) => !declared.has(id))).toEqual([])
	})
})

function writeJson(path: string, data: unknown): void {
	mkdirSync(join(path, ".."), { recursive: true })
	writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`, "utf-8")
}
