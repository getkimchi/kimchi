// Unit tests for the ACP project-trust surfacing payloads (LLM-3628):
// coarse blocked-category computation, push payload shape, and the
// set_project_trust decision parsing contract.

import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { RequestError } from "@agentclientprotocol/sdk/unstable"
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
	getProjectScopeTrustDecision,
	isProjectWorkspaceCodeAllowed,
	resetProjectScopeTrustForTests,
	setProjectScopeTrusted,
	setProjectWorkspaceCodeAllowed,
	TRUST_REQUIRING_PROJECT_RESOURCES,
} from "../../project-scope-trust.js"
import {
	buildPathTrustInfo,
	buildProjectTrustUpdate,
	buildProjectTrustUpdateForNotification,
	CATEGORY_PATHS,
	computeBlockedTrustCategories,
	isPathWithin,
	notifyProjectTrustUpdate,
	parentTrustPath,
	parsePathTrustDecision,
	parseProjectTrustDecision,
	projectTrustResponse,
	repinTrustAffectedSessions,
	UNCLASSIFIED_TRUST_PATHS,
} from "./trust-updates.js"

describe("computeBlockedTrustCategories", () => {
	let dir: string

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "trust-updates-"))
	})

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true })
		resetProjectScopeTrustForTests()
	})

	it("returns [] for a project with no trust-requiring resources", () => {
		expect(computeBlockedTrustCategories(dir)).toEqual([])
	})

	it("detects each category from its conventional paths", () => {
		mkdirSync(join(dir, ".kimchi", "skills"), { recursive: true })
		expect(computeBlockedTrustCategories(dir)).toEqual(["skills"])

		writeFileSync(join(dir, ".kimchi", "config.json"), "{}", "utf-8")
		expect(computeBlockedTrustCategories(dir)).toEqual(["skills", "project_config"])

		mkdirSync(join(dir, ".pi"), { recursive: true })
		writeFileSync(join(dir, ".pi", "settings.json"), "{}", "utf-8")
		expect(computeBlockedTrustCategories(dir)).toEqual(["skills", "project_config", "pi_settings"])
	})

	it("detects .claude/skills and .pi/agent/skills as skills", () => {
		mkdirSync(join(dir, ".claude", "skills"), { recursive: true })
		mkdirSync(join(dir, ".pi", "agent", "skills"), { recursive: true })
		expect(computeBlockedTrustCategories(dir)).toEqual(["skills"])
	})

	it("never enumerates paths — only the coarse category names", () => {
		mkdirSync(join(dir, ".kimchi", "skills", "some-secret-skill"), { recursive: true })
		writeFileSync(
			join(dir, ".kimchi", "skills", "some-secret-skill", "SKILL.md"),
			"---\nname: some-secret-skill\n---\nBody.\n",
			"utf-8",
		)
		const blocked = computeBlockedTrustCategories(dir)
		expect(blocked).toEqual(["skills"])
		expect(JSON.stringify(blocked)).not.toContain("some-secret-skill")
	})
})

describe("buildProjectTrustUpdate", () => {
	let dir: string
	let agentDir: string
	let store: ProjectTrustStore

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "trust-updates-"))
		agentDir = mkdtempSync(join(tmpdir(), "trust-updates-agent-"))
		store = new ProjectTrustStore(agentDir)
	})

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true })
		rmSync(agentDir, { recursive: true, force: true })
		resetProjectScopeTrustForTests()
	})

	it("reports no persisted or session decision when neither exists", () => {
		mkdirSync(join(dir, ".kimchi", "skills"), { recursive: true })
		expect(buildProjectTrustUpdate("s1", { cwd: dir, hasSessionDecision: false }, store)).toEqual({
			sessionId: "s1",
			trusted: false,
			hasPersistedDecision: false,
			hasSessionDecision: false,
			blocked: ["skills"],
		})
	})

	it("reports a persisted grant independently of the live session-decision state", () => {
		mkdirSync(join(dir, ".kimchi", "skills"), { recursive: true })
		store.set(dir, true)
		setProjectScopeTrusted(dir, true)
		expect(buildProjectTrustUpdate("s2", { cwd: dir, hasSessionDecision: false }, store)).toEqual({
			sessionId: "s2",
			trusted: true,
			hasPersistedDecision: true,
			hasSessionDecision: false,
			blocked: [],
		})
	})

	it("reports a persisted denial without losing the live session-decision state", () => {
		mkdirSync(join(dir, ".kimchi", "skills"), { recursive: true })
		store.set(dir, false)
		setProjectScopeTrusted(dir, false)
		expect(buildProjectTrustUpdate("s3", { cwd: dir, hasSessionDecision: true }, store)).toEqual({
			sessionId: "s3",
			trusted: false,
			hasPersistedDecision: true,
			hasSessionDecision: true,
			blocked: ["skills"],
		})
	})

	it("inherits hasPersistedDecision from the nearest persisted ancestor entry", () => {
		store.set(dir, false)
		const nested = join(dir, "packages", "app")
		mkdirSync(nested, { recursive: true })
		setProjectScopeTrusted(nested, false)
		expect(buildProjectTrustUpdate("s4", { cwd: nested, hasSessionDecision: false }, store)).toEqual({
			sessionId: "s4",
			trusted: false,
			hasPersistedDecision: true,
			hasSessionDecision: false,
			blocked: [],
		})
	})

	it.each([
		{ decision: "trust_session", trusted: true },
		{ decision: "deny", trusted: false },
	])("$decision sets hasSessionDecision without fabricating hasPersistedDecision", ({ trusted }) => {
		setProjectScopeTrusted(dir, trusted)
		expect(buildProjectTrustUpdate("s5", { cwd: dir, hasSessionDecision: true }, store)).toEqual({
			sessionId: "s5",
			trusted,
			hasPersistedDecision: false,
			hasSessionDecision: true,
			blocked: [],
		})
	})
})

describe("buildProjectTrustUpdateForNotification", () => {
	it("skips a malformed store with an actionable diagnostic that omits file contents", () => {
		const agentDir = mkdtempSync(join(tmpdir(), "trust-updates-malformed-"))
		const error = vi.spyOn(console, "error").mockImplementation(() => {})
		try {
			writeFileSync(join(agentDir, "trust.json"), '{"secret-store-content":')
			const update = buildProjectTrustUpdateForNotification(
				"s1",
				{ cwd: agentDir, hasSessionDecision: false },
				new ProjectTrustStore(agentDir),
				agentDir,
			)

			expect(update).toBeUndefined()
			const diagnostic = error.mock.calls.flat().join("\n")
			expect(diagnostic).toContain(join(agentDir, "trust.json"))
			expect(diagnostic).toContain("Repair or remove")
			expect(diagnostic).not.toContain("secret-store-content")
		} finally {
			error.mockRestore()
			rmSync(agentDir, { recursive: true, force: true })
		}
	})
})

describe("project trust payload", () => {
	const update = {
		sessionId: "s1",
		trusted: true,
		hasPersistedDecision: true,
		hasSessionDecision: true,
		blocked: [],
	} as const

	it("shares the full state between responses and notifications", () => {
		expect(projectTrustResponse(update)).toEqual({
			trusted: true,
			hasPersistedDecision: true,
			hasSessionDecision: true,
			blocked: [],
		})

		const notify = vi.fn(async () => {})
		notifyProjectTrustUpdate({ notify } as never, update)
		expect(notify).toHaveBeenCalledWith("_kimchi.dev/project_trust_update", {
			sessionId: "s1",
			trusted: true,
			hasPersistedDecision: true,
			hasSessionDecision: true,
			blocked: [],
		})
	})
})

describe("parseProjectTrustDecision", () => {
	it("accepts the five decisions", () => {
		expect(parseProjectTrustDecision("trust")).toBe("trust")
		expect(parseProjectTrustDecision("trust_session")).toBe("trust_session")
		expect(parseProjectTrustDecision("trust_parent")).toBe("trust_parent")
		expect(parseProjectTrustDecision("deny")).toBe("deny")
		expect(parseProjectTrustDecision("deny_persist")).toBe("deny_persist")
	})

	it("rejects anything else with invalidParams", () => {
		for (const bad of [undefined, null, "", "Trust", "allow", 42, { decision: "trust" }]) {
			expect(() => parseProjectTrustDecision(bad)).toThrow(RequestError)
		}
	})
})

describe("parentTrustPath", () => {
	it("returns the parent directory", () => {
		expect(parentTrustPath("/repo/packages/a")).toBe("/repo/packages")
	})

	it("returns undefined at the filesystem root", () => {
		expect(parentTrustPath("/")).toBeUndefined()
	})

	it("returns the parent of the canonical cwd for a symlink", () => {
		const root = mkdtempSync(join(tmpdir(), "trust-parent-symlink-"))
		try {
			const realParent = join(root, "real")
			mkdirSync(realParent)
			mkdirSync(join(realParent, "project"))
			mkdirSync(join(root, "links"))
			const link = join(root, "links", "alias")
			symlinkSync(join(realParent, "project"), link, "dir")

			expect(parentTrustPath(link)).toBe(realpathSync(realParent))
		} finally {
			rmSync(root, { recursive: true, force: true })
		}
	})
})

describe("isPathWithin", () => {
	it("matches the ancestor itself", () => {
		expect(isPathWithin("/repo", "/repo")).toBe(true)
	})

	it("matches descendants at any depth", () => {
		expect(isPathWithin("/repo/packages/a/src", "/repo")).toBe(true)
	})

	it("rejects siblings and unrelated paths (no prefix collision)", () => {
		expect(isPathWithin("/repo-other", "/repo")).toBe(false)
		expect(isPathWithin("/elsewhere/x", "/repo")).toBe(false)
	})
})

describe("parsePathTrustDecision", () => {
	it("accepts the persisted decisions", () => {
		expect(parsePathTrustDecision("trust")).toBe("trust")
		expect(parsePathTrustDecision("deny")).toBe("deny")
	})

	it("rejects session-scoped decisions and garbage", () => {
		for (const bad of [undefined, null, "", "trust_session", "trust_parent", "deny_persist", "remove", 42]) {
			expect(() => parsePathTrustDecision(bad)).toThrow(RequestError)
		}
	})
})

describe("buildPathTrustInfo", () => {
	let agentDir: string

	beforeEach(() => {
		agentDir = mkdtempSync(join(tmpdir(), "path-trust-store-"))
	})

	afterEach(() => {
		rmSync(agentDir, { recursive: true, force: true })
	})

	it("reports undecided with blocked categories and null source", () => {
		const dir = mkdtempSync(join(tmpdir(), "path-trust-dir-"))
		try {
			mkdirSync(join(dir, ".kimchi", "skills"), { recursive: true })
			const store = new ProjectTrustStore(agentDir)
			expect(buildPathTrustInfo(store, dir)).toEqual({
				hasPersistedDecision: false,
				trusted: false,
				blocked: ["skills"],
				decisionSource: null,
			})
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it("reports a stored grant with the canonicalized source", () => {
		const dir = mkdtempSync(join(tmpdir(), "path-trust-dir-"))
		try {
			const store = new ProjectTrustStore(agentDir)
			store.set(dir, true)
			expect(buildPathTrustInfo(store, dir)).toEqual({
				hasPersistedDecision: true,
				trusted: true,
				blocked: [],
				decisionSource: realpathSync(dir),
			})
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it("inherits an ancestor entry and reports the ancestor as source", () => {
		const dir = mkdtempSync(join(tmpdir(), "path-trust-dir-"))
		try {
			const store = new ProjectTrustStore(agentDir)
			store.set(dir, false) // stored refusal on the ancestor
			const nested = join(dir, "a", "b")
			mkdirSync(nested, { recursive: true })
			expect(buildPathTrustInfo(store, nested)).toEqual({
				hasPersistedDecision: true,
				trusted: false,
				blocked: [],
				decisionSource: realpathSync(dir),
			})
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})
})

describe("CATEGORY_PATHS vs TRUST_REQUIRING_PROJECT_RESOURCES", () => {
	it("deliberately leaves TypeScript execution resources unclassified", () => {
		const surfaced = new Set(Object.values(CATEGORY_PATHS).flat())
		const accounted = new Set(UNCLASSIFIED_TRUST_PATHS)
		const typescriptResources = [
			"package.json",
			"tsconfig.json",
			join("node_modules", "typescript"),
			join(".vscode", "pnpify", "typescript"),
			join(".yarn", "sdks", "typescript"),
			join(".pnpm", "sdks", "typescript"),
		]
		for (const resource of typescriptResources) {
			expect(accounted.has(resource), `${resource} must be explicitly unclassified for ACP`).toBe(true)
			expect(surfaced.has(resource), `${resource} must not be surfaced as another ACP category`).toBe(false)
		}
	})

	// Same cross-check pattern the detection list already uses against the
	// pi patch: a newly gated reader must be consciously classified here,
	// never silently invisible to ACP clients.
	it("every gated resource is surfaced as a category or explicitly unclassified", () => {
		const surfaced = new Set(Object.values(CATEGORY_PATHS).flat())
		const accounted = new Set(UNCLASSIFIED_TRUST_PATHS)
		for (const entry of TRUST_REQUIRING_PROJECT_RESOURCES) {
			expect(
				surfaced.has(entry) || accounted.has(entry),
				`${entry} is neither surfaced to ACP clients nor listed as unclassified — classify it`,
			).toBe(true)
		}
	})

	it("surfaces no paths the trust gate does not actually gate", () => {
		const known = new Set([...TRUST_REQUIRING_PROJECT_RESOURCES, ".pi/settings.json"])
		for (const path of [...Object.values(CATEGORY_PATHS).flat(), ...UNCLASSIFIED_TRUST_PATHS]) {
			expect(known.has(path), `${path} is not a gated resource — remove it`).toBe(true)
		}
	})
})

describe("repinTrustAffectedSessions", () => {
	const root = "/work/repo"
	const store = (entries: Record<string, boolean>) => ({
		getEntry: (cwd: string) => (cwd in entries ? { path: cwd, decision: entries[cwd] } : null),
	})

	afterEach(() => resetProjectScopeTrustForTests())

	it("pins both gates from the store entry for a session under the root", () => {
		const cwd = "/work/repo/app"
		repinTrustAffectedSessions([{ cwd }], store({ [cwd]: false }), root)
		expect(getProjectScopeTrustDecision(cwd)).toBe(false)
		expect(isProjectWorkspaceCodeAllowed(cwd)).toBe(false)

		repinTrustAffectedSessions([{ cwd }], store({ [cwd]: true }), root)
		expect(getProjectScopeTrustDecision(cwd)).toBe(true)
		expect(isProjectWorkspaceCodeAllowed(cwd)).toBe(true)
	})

	it("includes a session at the root itself", () => {
		repinTrustAffectedSessions([{ cwd: root }], store({ [root]: true }), root)
		expect(getProjectScopeTrustDecision(root)).toBe(true)
		expect(isProjectWorkspaceCodeAllowed(root)).toBe(true)
	})

	it("clears both pins when the store has no entry, so the walk reaches the ancestor", () => {
		const cwd = "/work/repo/app"
		setProjectScopeTrusted(cwd, false)
		setProjectWorkspaceCodeAllowed(cwd, false)
		setProjectScopeTrusted(root, true)
		setProjectWorkspaceCodeAllowed(root, true)

		repinTrustAffectedSessions([{ cwd }], store({}), root)

		expect(getProjectScopeTrustDecision(cwd)).toBe(true)
		expect(isProjectWorkspaceCodeAllowed(cwd)).toBe(true)
	})

	it("uses the in-memory override over the store for the matching cwd only", () => {
		const own = "/work/repo/app"
		const sibling = "/work/repo/lib"
		repinTrustAffectedSessions([{ cwd: own }, { cwd: sibling }], store({ [own]: false, [sibling]: false }), root, {
			cwd: own,
			trusted: true,
		})
		expect(getProjectScopeTrustDecision(own)).toBe(true)
		expect(isProjectWorkspaceCodeAllowed(own)).toBe(true)
		expect(getProjectScopeTrustDecision(sibling)).toBe(false)
		expect(isProjectWorkspaceCodeAllowed(sibling)).toBe(false)
	})

	it("leaves sessions outside the root untouched", () => {
		const outside = "/work/other"
		setProjectScopeTrusted(outside, true)
		setProjectWorkspaceCodeAllowed(outside, true)

		repinTrustAffectedSessions([{ cwd: outside }], store({ [outside]: false }), root)

		expect(getProjectScopeTrustDecision(outside)).toBe(true)
		expect(isProjectWorkspaceCodeAllowed(outside)).toBe(true)
	})
})
