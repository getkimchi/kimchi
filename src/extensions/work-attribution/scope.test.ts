import { execFileSync } from "node:child_process"
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as bridge from "@getkimchi/kimchi-bridge/reconcile"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { captureWorkAccount, sameWorkAccount, workRepository } from "./scope.js"

// The scope implementation — account verification, its cache, scope capture and storage — lives
// in the bridge at the pinned commit, where its behavior is covered by the bridge's own
// test/reconcile/work-attribution/scope.test.ts. These tests cover what stays here: the pure
// account comparison, Git-backed repository resolution, and the delegating surface that keeps
// one verification context for the whole process.
vi.mock("@getkimchi/kimchi-bridge/reconcile", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@getkimchi/kimchi-bridge/reconcile")>()
	return { ...actual, captureWorkAccount: vi.fn() }
})

const ORG = "30000000-0000-4000-8000-000000000003"
const USER = "40000000-0000-4000-8000-000000000004"
let root: string

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "kimchi-work-scope-cache-")))
	vi.mocked(bridge.captureWorkAccount).mockReset()
})
afterEach(() => {
	rmSync(root, { recursive: true, force: true })
})

it("matches accounts captured with the legacy console platform API base", () => {
	// Before platformApiUrl moved to the region's API origin, accounts captured
	// webAppUrl + "/api" as their base. Comparisons must keep matching those
	// stored accounts against the freshly derived base, in both the upgrade and
	// rollback direction.
	expect(
		sameWorkAccount(
			{ apiUrl: "https://app.kimchi.dev/api", organizationId: ORG, userId: USER },
			{ apiUrl: "https://api.cast.ai", organizationId: ORG, userId: USER },
		),
	).toBe(true)
	expect(
		sameWorkAccount(
			{ apiUrl: "https://app.eu.kimchi.dev/api", organizationId: ORG, userId: USER },
			{ apiUrl: "https://api.eu.cast.ai", organizationId: ORG, userId: USER },
		),
	).toBe(true)
	// A legacy base never matches another region's API origin.
	expect(
		sameWorkAccount(
			{ apiUrl: "https://app.kimchi.dev/api", organizationId: ORG, userId: USER },
			{ apiUrl: "https://api.eu.cast.ai", organizationId: ORG, userId: USER },
		),
	).toBe(false)
})

it("asks Git once per working folder for a while", async () => {
	const cwd = join(root, "repo")
	execFileSync("git", ["init", "-q", cwd])
	const repository = await workRepository(cwd)
	rmSync(join(cwd, ".git"), { recursive: true, force: true })
	// Within the window the folder keeps its repository without another Git process.
	expect(await workRepository(cwd)).toBe(repository)
})

it("delegates account capture to the bridge's single verification context", async () => {
	const account = { apiUrl: "https://account.example/api", organizationId: ORG, userId: USER }
	vi.mocked(bridge.captureWorkAccount).mockResolvedValue({ account, isCurrent: () => true })
	await expect(captureWorkAccount("/anywhere")).resolves.toMatchObject({ account })
	expect(vi.mocked(bridge.captureWorkAccount)).toHaveBeenCalledWith("/anywhere")
})
