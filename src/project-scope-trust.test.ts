import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import { hasTrustRequiringProjectResources } from "@earendil-works/pi-coding-agent"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import {
	clearProjectScopeTrust,
	getProjectScopeTrustDecision,
	isProjectScopeAllowed,
	isProjectWorkspaceCodeAllowed,
	isWorkspaceCodeDenialAutomatic,
	pinProjectTrustResolution,
	resetProjectScopeTrustForTests,
	setProjectScopeTrusted,
	setProjectWorkspaceCodeAllowed,
	subscribeProjectScopeTrustChanged,
	TRUST_REQUIRING_PROJECT_RESOURCES,
} from "./project-scope-trust.js"

const ROOT = join("/private", "tmp", "kimchi-gate")
const TYPESCRIPT_TRUST_RESOURCES = [
	"package.json",
	"tsconfig.json",
	"node_modules/typescript",
	".vscode/pnpify/typescript",
	".yarn/sdks/typescript",
	".pnpm/sdks/typescript",
] as const

describe("isProjectScopeAllowed", () => {
	it("fails closed when no decision was recorded", () => {
		resetProjectScopeTrustForTests()
		expect(isProjectScopeAllowed(join(ROOT, "cloned-repo"))).toBe(false)
	})

	it("honors a trusted decision for the exact cwd", () => {
		resetProjectScopeTrustForTests()
		setProjectScopeTrusted(join(ROOT, "repo"), true)
		expect(isProjectScopeAllowed(join(ROOT, "repo"))).toBe(true)
	})

	it("covers a whole working tree from an ancestor decision (ancestor-walking readers)", () => {
		resetProjectScopeTrustForTests()
		setProjectScopeTrusted(ROOT, true)
		expect(isProjectScopeAllowed(join(ROOT, "repo", "src", "feature"))).toBe(true)
	})

	it("nearest decision wins over an ancestor decision", () => {
		resetProjectScopeTrustForTests()
		setProjectScopeTrusted(ROOT, true)
		setProjectScopeTrusted(join(ROOT, "repo"), false)
		expect(isProjectScopeAllowed(join(ROOT, "repo", "sub"))).toBe(false)
	})

	it("a distrusted child does not affect a sibling", () => {
		resetProjectScopeTrustForTests()
		setProjectScopeTrusted(join(ROOT, "repo-a"), false)
		setProjectScopeTrusted(join(ROOT, "repo-b"), true)
		expect(isProjectScopeAllowed(join(ROOT, "repo-a"))).toBe(false)
		expect(isProjectScopeAllowed(join(ROOT, "repo-b"))).toBe(true)
	})

	it("resolves relative and non-canonical cwds against recorded decisions", () => {
		resetProjectScopeTrustForTests()
		const repo = join(ROOT, "repo")
		setProjectScopeTrusted(repo, true)
		expect(isProjectScopeAllowed(join(repo, "..", "repo", "nested"))).toBe(true)
		expect(isProjectScopeAllowed(relative(process.cwd(), join(repo, "nested")))).toBe(true)
	})

	it("defaults to the process cwd when no cwd is given", () => {
		resetProjectScopeTrustForTests()
		setProjectScopeTrusted(process.cwd(), true)
		expect(isProjectScopeAllowed()).toBe(true)
	})
})

describe("getProjectScopeTrustDecision", () => {
	it("distinguishes an absent decision from an explicit false denial", () => {
		resetProjectScopeTrustForTests()
		expect(getProjectScopeTrustDecision(join(ROOT, "repo"))).toBeUndefined()

		setProjectScopeTrusted(join(ROOT, "repo"), false)
		expect(getProjectScopeTrustDecision(join(ROOT, "repo"))).toBe(false)

		setProjectScopeTrusted(join(ROOT, "repo"), true)
		expect(getProjectScopeTrustDecision(join(ROOT, "repo"))).toBe(true)
	})

	it("returns the nearest ancestor decision", () => {
		resetProjectScopeTrustForTests()
		setProjectScopeTrusted(ROOT, true)
		setProjectScopeTrusted(join(ROOT, "repo"), false)
		expect(getProjectScopeTrustDecision(join(ROOT, "repo", "sub"))).toBe(false)
		expect(getProjectScopeTrustDecision(join(ROOT, "other"))).toBe(true)
	})
})

describe("isProjectWorkspaceCodeAllowed", () => {
	it("fails workspace-code permission closed when no state exists", () => {
		resetProjectScopeTrustForTests()
		const unrecordedCwd = join(ROOT, "unrecorded-repo")
		expect(isProjectWorkspaceCodeAllowed(unrecordedCwd)).toBe(false)

		setProjectWorkspaceCodeAllowed(process.cwd(), true)
		// @ts-expect-error workspace-code resolution requires an explicit cwd
		expect(isProjectWorkspaceCodeAllowed()).toBe(false)
	})

	it("uses the nearest cwd-or-ancestor decision", () => {
		resetProjectScopeTrustForTests()
		setProjectWorkspaceCodeAllowed(ROOT, true)
		expect(isProjectWorkspaceCodeAllowed(join(ROOT, "repo", "nested"))).toBe(true)

		setProjectWorkspaceCodeAllowed(join(ROOT, "repo"), false)
		expect(isProjectWorkspaceCodeAllowed(join(ROOT, "repo", "nested"))).toBe(false)
		expect(isProjectWorkspaceCodeAllowed(join(ROOT, "sibling"))).toBe(true)
	})

	it("resolves relative and non-canonical cwds against recorded decisions", () => {
		resetProjectScopeTrustForTests()
		const repo = join(ROOT, "repo")
		setProjectWorkspaceCodeAllowed(repo, true)
		expect(isProjectWorkspaceCodeAllowed(join(repo, "..", "repo", "nested"))).toBe(true)
		expect(isProjectWorkspaceCodeAllowed(relative(process.cwd(), join(repo, "nested")))).toBe(true)
	})

	it("clearProjectScopeTrust removes both capability decisions", () => {
		resetProjectScopeTrustForTests()
		const repo = join(ROOT, "repo")
		setProjectScopeTrusted(repo, true)
		setProjectWorkspaceCodeAllowed(repo, true)
		clearProjectScopeTrust(repo)
		expect(isProjectScopeAllowed(repo)).toBe(false)
		expect(isProjectWorkspaceCodeAllowed(repo)).toBe(false)
	})

	it("resetProjectScopeTrustForTests clears both capability maps", () => {
		const repo = join(ROOT, "repo")
		setProjectScopeTrusted(repo, true)
		setProjectWorkspaceCodeAllowed(repo, true)
		resetProjectScopeTrustForTests()
		expect(isProjectScopeAllowed(repo)).toBe(false)
		expect(isProjectWorkspaceCodeAllowed(repo)).toBe(false)
	})
})

describe("pinProjectTrustResolution", () => {
	const repo = join(ROOT, "pinned-repo")

	beforeEach(() => {
		resetProjectScopeTrustForTests()
	})

	it("pins both gates and marks the automatic no-resource split", () => {
		pinProjectTrustResolution(repo, { projectScopeAllowed: true, workspaceCodeAllowed: false })

		expect(isProjectScopeAllowed(repo)).toBe(true)
		expect(isProjectWorkspaceCodeAllowed(repo)).toBe(false)
		expect(isWorkspaceCodeDenialAutomatic(repo)).toBe(true)
	})

	it.each([
		[true, true],
		[false, false],
	])("does not mark an equal resolution (resources %s, code %s)", (projectScopeAllowed, workspaceCodeAllowed) => {
		pinProjectTrustResolution(repo, { projectScopeAllowed, workspaceCodeAllowed })

		expect(isProjectScopeAllowed(repo)).toBe(projectScopeAllowed)
		expect(isProjectWorkspaceCodeAllowed(repo)).toBe(workspaceCodeAllowed)
		expect(isWorkspaceCodeDenialAutomatic(repo)).toBe(false)
	})

	it("clears an earlier automatic mark when a later resolution is equal", () => {
		pinProjectTrustResolution(repo, { projectScopeAllowed: true, workspaceCodeAllowed: false })
		pinProjectTrustResolution(repo, { projectScopeAllowed: false, workspaceCodeAllowed: false })

		expect(isWorkspaceCodeDenialAutomatic(repo)).toBe(false)
	})

	it("marks only the exact cwd, not its descendants or ancestors", () => {
		pinProjectTrustResolution(repo, { projectScopeAllowed: true, workspaceCodeAllowed: false })

		expect(isWorkspaceCodeDenialAutomatic(join(repo, "nested"))).toBe(false)
		expect(isWorkspaceCodeDenialAutomatic(ROOT)).toBe(false)
		expect(isWorkspaceCodeDenialAutomatic(join(repo, "..", "pinned-repo"))).toBe(true)
	})

	it.each([true, false])("an intentional workspace-code decision (%s) clears the mark", (allowed) => {
		pinProjectTrustResolution(repo, { projectScopeAllowed: true, workspaceCodeAllowed: false })
		setProjectWorkspaceCodeAllowed(repo, allowed)

		expect(isWorkspaceCodeDenialAutomatic(repo)).toBe(false)
		expect(isProjectWorkspaceCodeAllowed(repo)).toBe(allowed)
	})

	it("clearProjectScopeTrust clears the mark", () => {
		pinProjectTrustResolution(repo, { projectScopeAllowed: true, workspaceCodeAllowed: false })
		clearProjectScopeTrust(repo)

		expect(isWorkspaceCodeDenialAutomatic(repo)).toBe(false)
	})

	it("resetProjectScopeTrustForTests clears the mark", () => {
		pinProjectTrustResolution(repo, { projectScopeAllowed: true, workspaceCodeAllowed: false })
		resetProjectScopeTrustForTests()

		expect(isWorkspaceCodeDenialAutomatic(repo)).toBe(false)
	})
})

describe("patched TypeScript trust-resource detection", () => {
	let project: string

	beforeEach(() => {
		project = mkdtempSync(join(tmpdir(), "typescript-project-trust-"))
	})

	afterEach(() => {
		rmSync(project, { recursive: true, force: true })
	})

	it.each(TYPESCRIPT_TRUST_RESOURCES)("detects %s at the cwd and through an ancestor", (resource) => {
		const resourcePath = join(project, resource)
		if (resource.endsWith(".json")) {
			writeFileSync(resourcePath, "{}\n")
		} else {
			mkdirSync(resourcePath, { recursive: true })
		}
		const nestedCwd = join(project, "nested", "session")
		mkdirSync(nestedCwd, { recursive: true })

		expect(hasTrustRequiringProjectResources(project)).toBe(true)
		expect(hasTrustRequiringProjectResources(nestedCwd)).toBe(true)
	})

	it.each(["package.json", "tsconfig.json"])("detects nested %s markers at depths one and two only", (marker) => {
		for (const relativeParent of ["one", join("one", "two")]) {
			const fixture = mkdtempSync(join(tmpdir(), "typescript-nested-trust-"))
			try {
				mkdirSync(join(fixture, relativeParent), { recursive: true })
				writeFileSync(join(fixture, relativeParent, marker), "{}\n")
				expect(hasTrustRequiringProjectResources(fixture)).toBe(true)
			} finally {
				rmSync(fixture, { recursive: true, force: true })
			}
		}

		const deepMarker = join(project, "one", "two", "three", marker)
		mkdirSync(dirname(deepMarker), { recursive: true })
		writeFileSync(deepMarker, "{}\n")
		expect(hasTrustRequiringProjectResources(project)).toBe(false)
	})

	it.each([
		"node_modules",
		"vendor",
		"dist",
		"build",
		"out",
		"target",
		".hidden",
	])("does not discover nested TypeScript markers inside %s", (directory) => {
		const marker = join(project, directory, "nested", "package.json")
		mkdirSync(dirname(marker), { recursive: true })
		writeFileSync(marker, "{}\n")
		expect(hasTrustRequiringProjectResources(project)).toBe(false)
	})

	it("keeps projects without trust-requiring resources automatically trusted", () => {
		expect(hasTrustRequiringProjectResources(project)).toBe(false)
	})
})

describe("subscribeProjectScopeTrustChanged", () => {
	it("batches synchronous set and clear writes into one later notification with the final ancestor-aware value", async () => {
		resetProjectScopeTrustForTests()
		const repo = join(ROOT, "repo")
		const values: boolean[] = []
		const unsubscribe = subscribeProjectScopeTrustChanged(() => {
			values.push(isProjectScopeAllowed(join(repo, "nested")))
		})
		try {
			setProjectScopeTrusted(ROOT, true)
			setProjectScopeTrusted(repo, false)
			clearProjectScopeTrust(repo)
			expect(values).toEqual([])
			await Promise.resolve()
			expect(values).toEqual([true])
		} finally {
			unsubscribe()
		}
	})

	it("notifies when a clear write is the only change", async () => {
		resetProjectScopeTrustForTests()
		setProjectScopeTrusted(ROOT, true)
		setProjectScopeTrusted(join(ROOT, "repo"), false)
		await Promise.resolve()
		let notifications = 0
		const unsubscribe = subscribeProjectScopeTrustChanged(() => {
			notifications += 1
		})
		try {
			clearProjectScopeTrust(join(ROOT, "repo"))
			expect(notifications).toBe(0)
			await Promise.resolve()
			expect(notifications).toBe(1)
		} finally {
			unsubscribe()
		}
	})

	it("stops delivery after an idempotent unsubscribe", async () => {
		resetProjectScopeTrustForTests()
		let notifications = 0
		const unsubscribe = subscribeProjectScopeTrustChanged(() => {
			notifications += 1
		})
		setProjectScopeTrusted(ROOT, true)
		unsubscribe()
		unsubscribe()
		await Promise.resolve()
		expect(notifications).toBe(0)
		setProjectScopeTrusted(ROOT, false)
		await Promise.resolve()
		expect(notifications).toBe(0)
	})

	it("isolates a throwing listener from other listeners", async () => {
		resetProjectScopeTrustForTests()
		let secondListenerCalls = 0
		const unsubscribeFirst = subscribeProjectScopeTrustChanged(() => {
			throw new Error("listener failed")
		})
		const unsubscribeSecond = subscribeProjectScopeTrustChanged(() => {
			secondListenerCalls += 1
		})
		try {
			setProjectScopeTrusted(ROOT, true)
			await Promise.resolve()
			expect(secondListenerCalls).toBe(1)
		} finally {
			unsubscribeFirst()
			unsubscribeSecond()
		}
	})
})

describe("TRUST_REQUIRING_PROJECT_RESOURCES stays in sync with the pi patch", () => {
	it("the patch's embedded KIMCHI_TRUST_REQUIRING_PROJECT_RESOURCES matches the first-party constant", () => {
		// Derive the patch path from package.json (the pin) and pnpm-workspace.yaml
		// (the patch entry) — the pinned dependency version names the
		// patchedDependencies key; hardcoding the patch filename would go stale on
		// every pi upgrade.
		const pkgDir = join(dirname(fileURLToPath(import.meta.url)), "..")
		const pkg = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf-8")) as {
			dependencies: Record<string, string>
		}
		const pin = pkg.dependencies["@earendil-works/pi-coding-agent"]
		// patchedDependencies lives in pnpm-workspace.yaml — pnpm 10 no longer
		// reads the `pnpm` field from package.json. A targeted regex beats
		// pulling in a YAML parser for one mapping.
		const workspaceYaml = readFileSync(join(pkgDir, "pnpm-workspace.yaml"), "utf-8")
		const escapedPin = pin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
		const patchRel = workspaceYaml.match(
			new RegExp(`^\\s*['"]@earendil-works/pi-coding-agent@${escapedPin}['"]\\s*:\\s*['"]?([^\\s'"]+)`, "m"),
		)?.[1]
		if (!patchRel) {
			throw new Error(`no patchedDependencies entry for @earendil-works/pi-coding-agent@${pin}`)
		}
		const patchPath = join(pkgDir, patchRel)
		const patch = readFileSync(patchPath, "utf-8")
		const match = patch.match(/const KIMCHI_TRUST_REQUIRING_PROJECT_RESOURCES = \[([\s\S]*?)\]/)
		if (!match) {
			throw new Error("KIMCHI_TRUST_REQUIRING_PROJECT_RESOURCES not found in the pi patch")
		}
		const embedded = [...match[1].matchAll(/"([^"]+)"/g)].map((m) => m[1])
		// Exact set equality (sorted): a reader gated without a scan entry — or a
		// stale scan entry for a removed reader — fails here instead of shipping
		// as a silent auto-trust gap.
		expect([...embedded].sort()).toEqual([...TRUST_REQUIRING_PROJECT_RESOURCES].sort())
		expect(patch).toContain("Project-provided TypeScript language servers and compilers may execute code.")
	})
})
