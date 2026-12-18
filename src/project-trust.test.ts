import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type DefaultProjectTrust, ProjectTrustStore, SettingsManager } from "@earendil-works/pi-coding-agent"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
	type ProjectTrustResolution,
	resolveHeadlessProjectTrust,
	resolveHeadlessProjectTrustResolution,
	resolvePreMainProjectTrust,
	resolvePreMainProjectTrustResolution,
	resolvePreMainProjectTrustResolutionWithOverrides,
	resolvePreMainProjectTrustWithOverrides,
} from "./project-trust.js"

let root: string
let cwd: string
let agentDir: string

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "kimchi-project-trust-"))
	cwd = join(root, "project")
	agentDir = join(root, "agent")
	mkdirSync(cwd, { recursive: true })
	mkdirSync(agentDir, { recursive: true })
})

afterEach(() => {
	vi.restoreAllMocks()
	rmSync(root, { recursive: true, force: true })
})

function addProjectSettings(settings: Record<string, unknown> = {}): void {
	mkdirSync(join(cwd, ".pi"), { recursive: true })
	writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify(settings))
}

function writeGlobalDefaultProjectTrust(defaultProjectTrust: string): void {
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProjectTrust }))
}

describe("resolveHeadlessProjectTrustResolution", () => {
	const cases: Array<{
		name: string
		resources: boolean
		decision?: boolean
		defaultProjectTrust: DefaultProjectTrust | undefined
		expected: ProjectTrustResolution
	}> = [
		{
			name: "persisted trust without resources",
			resources: false,
			decision: true,
			defaultProjectTrust: "ask",
			expected: { projectScopeAllowed: true, workspaceCodeAllowed: true },
		},
		{
			name: "persisted trust with resources",
			resources: true,
			decision: true,
			defaultProjectTrust: "ask",
			expected: { projectScopeAllowed: true, workspaceCodeAllowed: true },
		},
		{
			name: "persisted denial without resources",
			resources: false,
			decision: false,
			defaultProjectTrust: "ask",
			expected: { projectScopeAllowed: false, workspaceCodeAllowed: false },
		},
		{
			name: "persisted denial with resources",
			resources: true,
			decision: false,
			defaultProjectTrust: "ask",
			expected: { projectScopeAllowed: false, workspaceCodeAllowed: false },
		},
		{
			name: "persisted denial without resources under always",
			resources: false,
			decision: false,
			defaultProjectTrust: "always",
			expected: { projectScopeAllowed: false, workspaceCodeAllowed: false },
		},
		{
			name: "no resources with ask",
			resources: false,
			defaultProjectTrust: "ask",
			expected: { projectScopeAllowed: true, workspaceCodeAllowed: false },
		},
		{
			name: "no resources with always",
			resources: false,
			defaultProjectTrust: "always",
			expected: { projectScopeAllowed: true, workspaceCodeAllowed: true },
		},
		{
			name: "no resources with never",
			resources: false,
			defaultProjectTrust: "never",
			expected: { projectScopeAllowed: true, workspaceCodeAllowed: false },
		},
		{
			name: "no resources with an undefined default",
			resources: false,
			defaultProjectTrust: undefined,
			expected: { projectScopeAllowed: true, workspaceCodeAllowed: false },
		},
		{
			name: "resources with always",
			resources: true,
			defaultProjectTrust: "always",
			expected: { projectScopeAllowed: true, workspaceCodeAllowed: true },
		},
		{
			name: "resources with never",
			resources: true,
			defaultProjectTrust: "never",
			expected: { projectScopeAllowed: false, workspaceCodeAllowed: false },
		},
		{
			name: "resources with headless ask",
			resources: true,
			defaultProjectTrust: "ask",
			expected: { projectScopeAllowed: false, workspaceCodeAllowed: false },
		},
	]

	it.each(cases)("resolves project and workspace-code capabilities: $name", (testCase) => {
		if (testCase.resources) addProjectSettings()
		if (testCase.decision !== undefined) new ProjectTrustStore(agentDir).set(cwd, testCase.decision)
		expect(resolveHeadlessProjectTrustResolution(cwd, agentDir, testCase.defaultProjectTrust)).toEqual(
			testCase.expected,
		)
	})

	it("fails both capabilities closed when the trust store throws", () => {
		vi.spyOn(ProjectTrustStore.prototype, "get").mockImplementation(() => {
			throw new Error("trust store unavailable")
		})
		expect(resolveHeadlessProjectTrustResolution(cwd, agentDir, "always")).toEqual({
			projectScopeAllowed: false,
			workspaceCodeAllowed: false,
		})
	})
})

describe("resolvePreMainProjectTrustResolution", () => {
	it("resolves both capabilities from the global default", () => {
		addProjectSettings()
		writeGlobalDefaultProjectTrust("always")
		expect(resolvePreMainProjectTrustResolution(cwd, agentDir)).toEqual({
			projectScopeAllowed: true,
			workspaceCodeAllowed: true,
		})
	})

	it("fails both capabilities closed when settings resolution throws", () => {
		vi.spyOn(SettingsManager, "create").mockImplementation(() => {
			throw new Error("settings unavailable")
		})
		expect(resolvePreMainProjectTrustResolution(cwd, agentDir)).toEqual({
			projectScopeAllowed: false,
			workspaceCodeAllowed: false,
		})
	})
})

describe("resolvePreMainProjectTrustResolutionWithOverrides", () => {
	it.each([
		{ name: "approve without resources", resources: false, override: true },
		{ name: "approve with resources", resources: true, override: true },
		{ name: "no-approve without resources", resources: false, override: false },
		{ name: "no-approve with resources", resources: true, override: false },
	])("resolves both capabilities for $name", ({ resources, override }) => {
		if (resources) addProjectSettings()
		expect(resolvePreMainProjectTrustResolutionWithOverrides(cwd, agentDir, override)).toEqual({
			projectScopeAllowed: override,
			workspaceCodeAllowed: override,
		})
	})

	it("applies an override before settings resolution", () => {
		const createSettings = vi.spyOn(SettingsManager, "create")
		expect(resolvePreMainProjectTrustResolutionWithOverrides(cwd, agentDir, true)).toEqual({
			projectScopeAllowed: true,
			workspaceCodeAllowed: true,
		})
		expect(createSettings).not.toHaveBeenCalled()
	})

	it("without an override, resolves the persisted decision for both capabilities", () => {
		new ProjectTrustStore(agentDir).set(cwd, true)
		expect(resolvePreMainProjectTrustResolutionWithOverrides(cwd, agentDir, undefined)).toEqual({
			projectScopeAllowed: true,
			workspaceCodeAllowed: true,
		})
	})
})

describe("boolean project trust resolvers", () => {
	it("delegate to projectScopeAllowed from their dual-capability counterparts", () => {
		addProjectSettings()
		writeGlobalDefaultProjectTrust("always")
		new ProjectTrustStore(agentDir).set(cwd, false)

		const headless = resolveHeadlessProjectTrustResolution(cwd, agentDir, "always")
		expect(resolveHeadlessProjectTrust(cwd, agentDir, "always")).toBe(headless.projectScopeAllowed)
		const preMain = resolvePreMainProjectTrustResolution(cwd, agentDir)
		expect(resolvePreMainProjectTrust(cwd, agentDir)).toBe(preMain.projectScopeAllowed)
		const overridden = resolvePreMainProjectTrustResolutionWithOverrides(cwd, agentDir, true)
		expect(resolvePreMainProjectTrustWithOverrides(cwd, agentDir, true)).toBe(overridden.projectScopeAllowed)
	})
})

describe("resolveHeadlessProjectTrust", () => {
	it("trusts a cwd with no trust-requiring project resources", () => {
		expect(resolveHeadlessProjectTrust(cwd, agentDir, "ask")).toBe(true)
	})

	it("falls back to untrusted when project settings exist and no decision was persisted", () => {
		addProjectSettings({ httpIdleTimeoutMs: 0 })
		expect(resolveHeadlessProjectTrust(cwd, agentDir, "ask")).toBe(false)
		expect(resolveHeadlessProjectTrust(cwd, agentDir, undefined)).toBe(false)
	})

	it("honors a persisted trust decision", () => {
		addProjectSettings()
		new ProjectTrustStore(agentDir).set(cwd, true)
		expect(resolveHeadlessProjectTrust(cwd, agentDir, "ask")).toBe(true)
	})

	it("honors a persisted distrust decision even when the default is always", () => {
		addProjectSettings()
		new ProjectTrustStore(agentDir).set(cwd, false)
		expect(resolveHeadlessProjectTrust(cwd, agentDir, "always")).toBe(false)
	})

	it("applies the defaultProjectTrust setting when no decision was persisted", () => {
		addProjectSettings()
		expect(resolveHeadlessProjectTrust(cwd, agentDir, "always")).toBe(true)
		expect(resolveHeadlessProjectTrust(cwd, agentDir, "never")).toBe(false)
	})
})

describe("resolvePreMainProjectTrust", () => {
	it("fails closed when a decision is needed but none was persisted (ask default)", () => {
		addProjectSettings()
		expect(resolvePreMainProjectTrust(cwd, agentDir)).toBe(false)
	})

	it("honors a persisted trust decision without prompting again", () => {
		addProjectSettings()
		new ProjectTrustStore(agentDir).set(cwd, true)
		expect(resolvePreMainProjectTrust(cwd, agentDir)).toBe(true)
	})

	it("reads defaultProjectTrust=always from the global scope", () => {
		addProjectSettings()
		writeGlobalDefaultProjectTrust("always")
		expect(resolvePreMainProjectTrust(cwd, agentDir)).toBe(true)
	})

	it("a project settings file cannot grant itself trust via defaultProjectTrust", () => {
		// The default must be read from the global (agentDir) scope only — a
		// project settings.json claiming defaultProjectTrust: always must not
		// open the pre-main gate.
		addProjectSettings({ defaultProjectTrust: "always" })
		expect(resolvePreMainProjectTrust(cwd, agentDir)).toBe(false)
	})

	it("trusts a cwd with no trust-requiring project resources", () => {
		expect(resolvePreMainProjectTrust(cwd, agentDir)).toBe(true)
	})
})

describe("resolvePreMainProjectTrustWithOverrides", () => {
	it("--no-approve forces untrusted even with a persisted trust decision", () => {
		addProjectSettings()
		new ProjectTrustStore(agentDir).set(cwd, true)
		// A previously trusted project's config must not leak into a
		// --no-approve run before pi processes the flag.
		expect(resolvePreMainProjectTrustWithOverrides(cwd, agentDir, false)).toBe(false)
	})

	it("--approve forces trusted without a persisted decision", () => {
		addProjectSettings()
		expect(resolvePreMainProjectTrustWithOverrides(cwd, agentDir, true)).toBe(true)
	})

	it("without an override, the persisted decision decides", () => {
		addProjectSettings()
		new ProjectTrustStore(agentDir).set(cwd, true)
		expect(resolvePreMainProjectTrustWithOverrides(cwd, agentDir, undefined)).toBe(true)
	})
})
