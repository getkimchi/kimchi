import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { resetProjectScopeTrustForTests, setProjectWorkspaceCodeAllowed } from "../../project-scope-trust.js"
import {
	assertCanAcquireServer,
	canAcquireServer,
	canAcquireServerAtRoot,
	isWorkspaceTypeScript,
	TYPESCRIPT_PROJECT_TRUST_ERROR,
	TypeScriptProjectTrustError,
} from "./trust-policy.js"
import type { ServerConfig } from "./types.js"

const SESSION_CWD = "/workspace/repo"
const SCOPE = { sessionCwd: SESSION_CWD } as const

function server(name: string): ServerConfig {
	return {
		name,
		language: name,
		command: name,
		extensions: ["ts"],
	}
}

beforeEach(() => {
	resetProjectScopeTrustForTests()
})

describe("isWorkspaceTypeScript", () => {
	it.each(["typescript-native", "typescript-language-server"])("recognizes %s", (name) => {
		expect(isWorkspaceTypeScript(server(name))).toBe(true)
	})

	it.each([
		"gopls",
		"pyright",
		"typescript",
		"typescript-language-server-wrapper",
	])("does not classify %s as workspace TypeScript", (name) => {
		expect(isWorkspaceTypeScript(server(name))).toBe(false)
	})
})

describe("canAcquireServer", () => {
	it.each([
		"typescript-native",
		"typescript-language-server",
	])("denies %s when workspace-code permission is missing", (name) => {
		expect(canAcquireServer(server(name), SCOPE)).toBe(false)
	})

	it.each([
		"typescript-native",
		"typescript-language-server",
	])("denies %s when workspace-code permission is explicitly false", (name) => {
		setProjectWorkspaceCodeAllowed(SESSION_CWD, false)
		expect(canAcquireServer(server(name), SCOPE)).toBe(false)
	})

	it.each([
		"typescript-native",
		"typescript-language-server",
	])("permits %s when workspace-code permission is explicitly true", (name) => {
		setProjectWorkspaceCodeAllowed(SESSION_CWD, true)
		expect(canAcquireServer(server(name), SCOPE)).toBe(true)
	})

	it("uses the session cwd rather than another project's permission", () => {
		setProjectWorkspaceCodeAllowed("/workspace/other", true)
		expect(canAcquireServer(server("typescript-native"), SCOPE)).toBe(false)
	})

	it("denies an empty session cwd", () => {
		expect(canAcquireServer(server("typescript-native"), { sessionCwd: "" })).toBe(false)
	})

	it.each(["gopls", "pyright"])("does not require workspace-code permission for %s", (name) => {
		expect(canAcquireServer(server(name), SCOPE)).toBe(true)
		expect(canAcquireServer(server(name), { sessionCwd: "" })).toBe(true)
	})
})

describe("assertCanAcquireServer", () => {
	it("throws the dedicated error and message for denied TypeScript", () => {
		setProjectWorkspaceCodeAllowed(SESSION_CWD, false)
		expect(() => assertCanAcquireServer(server("typescript-native"), SCOPE)).toThrow(TypeScriptProjectTrustError)
		expect(() => assertCanAcquireServer(server("typescript-language-server"), SCOPE)).toThrow(
			TYPESCRIPT_PROJECT_TRUST_ERROR,
		)
	})

	it("does not throw for trusted TypeScript", () => {
		setProjectWorkspaceCodeAllowed(SESSION_CWD, true)
		expect(() => assertCanAcquireServer(server("typescript-native"), SCOPE)).not.toThrow()
		expect(() => assertCanAcquireServer(server("typescript-language-server"), SCOPE)).not.toThrow()
	})

	it("does not throw for another language without trust state", () => {
		expect(() => assertCanAcquireServer(server("gopls"), SCOPE)).not.toThrow()
	})
})

describe("canAcquireServerAtRoot on a case-insensitive file system", () => {
	const caseInsensitive = process.platform === "darwin" || process.platform === "win32"
	let base: string

	beforeEach(() => {
		base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lsp-trust-case-")))
		fs.mkdirSync(path.join(base, "CaseRepo", "pkg"), { recursive: true })
		fs.mkdirSync(path.join(base, "CaseRepo", ".git"))
	})

	afterEach(() => {
		fs.rmSync(base, { recursive: true, force: true })
	})

	it.runIf(caseInsensitive)("ends the repository walk when the paths differ only in case", () => {
		const sessionCwd = path.join(base, "CaseRepo")
		setProjectWorkspaceCodeAllowed(sessionCwd, true)
		const root = path.join(base, "caserepo", "pkg")
		expect(canAcquireServerAtRoot(server("typescript-native"), root, { sessionCwd })).toBe(true)
	})

	it.runIf(caseInsensitive)("ends the walk for a root whose tail does not exist yet", () => {
		const sessionCwd = path.join(base, "caserepo")
		setProjectWorkspaceCodeAllowed(sessionCwd, true)
		const root = path.join(base, "CaseRepo", "Missing", "pkg")
		expect(canAcquireServerAtRoot(server("typescript-native"), root, { sessionCwd })).toBe(true)
	})

	it.runIf(caseInsensitive)("still finds a nested repository when the paths differ in case", () => {
		const sessionCwd = path.join(base, "CaseRepo")
		setProjectWorkspaceCodeAllowed(sessionCwd, true)
		fs.writeFileSync(path.join(base, "CaseRepo", "pkg", ".git"), "gitdir: /elsewhere\n")
		const root = path.join(base, "caserepo", "PKG")
		expect(canAcquireServerAtRoot(server("typescript-native"), root, { sessionCwd })).toBe(false)
	})
})
