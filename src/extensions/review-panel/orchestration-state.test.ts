import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import {
	REVIEW_ORCHESTRATION_STATE_VERSION,
	REVIEW_SETUP_STATE_VERSION,
	type ReviewOrchestrationState,
	ReviewOrchestrationStore,
	type ReviewSetupState,
	readReviewOrchestrationState,
	readReviewSetupState,
} from "./orchestration-state.js"
import { reviewPanelPaths } from "./output.js"

const setup: ReviewSetupState = {
	schema_version: REVIEW_SETUP_STATE_VERSION,
	startedAt: 100,
	cutoffFired: false,
	worktrees: [{ worktree: "spec", path: "/fixture/spec", status: "ready", note: "Ready." }],
}

const orchestration: ReviewOrchestrationState = {
	schema_version: REVIEW_ORCHESTRATION_STATE_VERSION,
	phase: "lenses",
	execute: true,
	lensesStarted: true,
	orchestrator: { id: "orchestrator", status: "running", worktreePath: "/fixture/orchestrator" },
	followUps: [],
	suiteOutcome: { status: "not_run", note: "No test outcome yet." },
	unresolvedQuestions: [],
}

describe("review orchestration durable state", () => {
	let outputDir: string

	beforeEach(() => {
		outputDir = mkdtempSync(join(tmpdir(), "review-orchestration-state-"))
	})

	afterEach(() => rmSync(outputDir, { recursive: true, force: true }))

	function write(path: string, value: unknown): void {
		mkdirSync(dirname(path), { recursive: true })
		writeFileSync(path, JSON.stringify(value))
	}

	it("versions coordinator-owned setup state explicitly", () => {
		expect(REVIEW_SETUP_STATE_VERSION).toBe("review-setup/v2")
	})

	it("rejects an unsupported setup schema version with its path", async () => {
		const path = reviewPanelPaths(outputDir).setupPath
		write(path, { ...setup, schema_version: "review-setup/v3" })

		await expect(readReviewSetupState(outputDir)).rejects.toThrow(path)
		await expect(readReviewSetupState(outputDir)).rejects.toThrow(REVIEW_SETUP_STATE_VERSION)
	})

	it("rejects an unsupported orchestration schema version with its path", async () => {
		const path = reviewPanelPaths(outputDir).orchestrationPath
		write(path, { ...orchestration, schema_version: "review-orchestration/v2" })

		await expect(readReviewOrchestrationState(outputDir)).rejects.toThrow(path)
		await expect(readReviewOrchestrationState(outputDir)).rejects.toThrow(REVIEW_ORCHESTRATION_STATE_VERSION)
	})

	it("reports malformed JSON with its sidecar path", async () => {
		const paths = reviewPanelPaths(outputDir)
		mkdirSync(dirname(paths.setupPath), { recursive: true })
		writeFileSync(paths.setupPath, "{")
		writeFileSync(paths.orchestrationPath, "{")

		await expect(readReviewSetupState(outputDir)).rejects.toThrow(paths.setupPath)
		await expect(readReviewOrchestrationState(outputDir)).rejects.toThrow(paths.orchestrationPath)
	})

	it("rejects setup worktrees without their required recovery fields", async () => {
		const paths = reviewPanelPaths(outputDir)
		write(paths.setupPath, { ...setup, worktrees: [{ worktree: "spec", status: "ready" }] })
		write(paths.orchestrationPath, orchestration)

		await expect(ReviewOrchestrationStore.load(outputDir)).rejects.toThrow(paths.setupPath)
	})

	it("rejects an orchestration suite outcome without its required note", async () => {
		const paths = reviewPanelPaths(outputDir)
		write(paths.setupPath, setup)
		write(paths.orchestrationPath, { ...orchestration, suiteOutcome: { status: "partial" } })

		await expect(ReviewOrchestrationStore.load(outputDir)).rejects.toThrow(paths.orchestrationPath)
	})

	it("loads a persisted unknown suite outcome", async () => {
		const paths = reviewPanelPaths(outputDir)
		const unknownOutcome = {
			status: "unknown",
			note: "No relevant-test outcome was reported before the review finished.",
		}
		write(paths.setupPath, setup)
		write(paths.orchestrationPath, { ...orchestration, suiteOutcome: unknownOutcome })

		await expect(readReviewOrchestrationState(outputDir)).resolves.toMatchObject({ suiteOutcome: unknownOutcome })
	})

	it("loads existing v1 sidecars with optional fields omitted", async () => {
		const paths = reviewPanelPaths(outputDir)
		write(paths.setupPath, { ...setup, schema_version: "review-setup/v1" })
		write(paths.orchestrationPath, orchestration)

		const store = await ReviewOrchestrationStore.load(outputDir)

		expect(store.setupState).toEqual({ ...setup, schema_version: "review-setup/v1" })
		expect(store.orchestrationState).toEqual(orchestration)
	})

	it.each([
		"review-setup/v1",
		"review-setup/v2",
	] as const)("loads persisted %s state with an already-normalized recipe cwd", async (schema_version) => {
		const persisted = {
			...setup,
			schema_version,
			setup: {
				kind: "recipe",
				commands: [
					{ command: "probe-root", cwd: "." },
					{ command: "probe-nested", cwd: "packages/app" },
				],
			},
		}
		write(reviewPanelPaths(outputDir).setupPath, persisted)

		await expect(readReviewSetupState(outputDir)).resolves.toEqual(persisted)
	})

	it.each([
		{
			name: "an absolute recipe cwd",
			declaration: { kind: "recipe", commands: [{ command: "probe", cwd: "/outside" }] },
		},
		{
			name: "an escaping recipe cwd",
			declaration: { kind: "recipe", commands: [{ command: "probe", cwd: "../outside" }] },
		},
		{
			name: "a non-normalized recipe cwd",
			declaration: { kind: "recipe", commands: [{ command: "probe", cwd: "packages/app/" }] },
		},
		{ name: "an empty reason", declaration: { kind: "unavailable", reason: "" } },
	])("rejects persisted setup with $name", async ({ declaration }) => {
		const paths = reviewPanelPaths(outputDir)
		write(paths.setupPath, { ...setup, setup: declaration })

		await expect(readReviewSetupState(outputDir)).rejects.toThrow(paths.setupPath)
	})

	it("round-trips structured shared setup while keeping it optional for old state", async () => {
		const paths = reviewPanelPaths(outputDir)
		const withShared = {
			...orchestration,
			shared: {
				artifacts: ["fixture artifact"],
				paths: ["fixture/shared"],
				commands: ["run scoped check"],
			},
		}
		write(paths.setupPath, setup)
		write(paths.orchestrationPath, withShared)

		await expect(readReviewOrchestrationState(outputDir)).resolves.toEqual(withShared)
		write(paths.orchestrationPath, { ...withShared, shared: { artifacts: [], paths: "not-a-list" } })
		await expect(readReviewOrchestrationState(outputDir)).rejects.toThrow("invalid phase, execution, or agent metadata")
	})

	it("round-trips a bounded change brief while keeping legacy state loadable", async () => {
		const paths = reviewPanelPaths(outputDir)
		const withBrief = { ...orchestration, changeBrief: "Source pr.md: preserve valid exports." }
		write(paths.setupPath, setup)
		write(paths.orchestrationPath, withBrief)
		await expect(readReviewOrchestrationState(outputDir)).resolves.toEqual(withBrief)
		write(paths.orchestrationPath, { ...orchestration, changeBrief: "🙂".repeat(3000) })
		await expect(readReviewOrchestrationState(outputDir)).rejects.toThrow("invalid phase, execution, or agent metadata")
		write(paths.orchestrationPath, orchestration)
		await expect(readReviewOrchestrationState(outputDir)).resolves.toEqual(orchestration)
	})

	it("round-trips valid head and base follow-ups", async () => {
		const paths = reviewPanelPaths(outputDir)
		const withFollowUps = {
			...orchestration,
			followUps: [
				{
					id: "follow-up-1",
					status: "submitted",
					worktreePath: "/fixture/head",
					prompt: "Verify the head revision.",
					revision: "head",
				},
				{
					id: "follow-up-2",
					status: "failed",
					worktreePath: "/fixture/base",
					prompt: "Compare the base revision.",
					revision: "base",
				},
			],
		}
		write(paths.setupPath, setup)
		write(paths.orchestrationPath, withFollowUps)

		await expect(readReviewOrchestrationState(outputDir)).resolves.toEqual(withFollowUps)
	})

	it("reads back a follow-up that is still queued (crash while it waits for a slot)", async () => {
		const store = await ReviewOrchestrationStore.create(outputDir, { setup, orchestration })
		// Same write as panel.ts startFollowUp.
		await store.updateOrchestration((state) => {
			state.phase = "follow-ups"
			state.followUps.push({
				id: "follow-up-1",
				prompt: "Check X",
				revision: "head",
				status: "queued",
				worktreePath: "",
			})
		})

		await expect(readReviewOrchestrationState(outputDir)).resolves.toMatchObject({
			followUps: [{ id: "follow-up-1", status: "queued" }],
		})
		await expect(
			ReviewOrchestrationStore.recover(outputDir, { execute: true, lensesStarted: true }),
		).resolves.toBeDefined()
	})

	it.each([
		{
			name: "missing prompt",
			followUp: { id: "follow-up-1", status: "running", worktreePath: "/fixture/head", revision: "head" },
		},
		{
			name: "invalid revision",
			followUp: {
				id: "follow-up-1",
				status: "running",
				worktreePath: "/fixture/head",
				prompt: "Verify the change.",
				revision: "both",
			},
		},
		{
			name: "invalid agent status",
			followUp: {
				id: "follow-up-1",
				status: "complete",
				worktreePath: "/fixture/head",
				prompt: "Verify the change.",
				revision: "head",
			},
		},
	])("rejects a follow-up with a $name", async ({ followUp }) => {
		const paths = reviewPanelPaths(outputDir)
		write(paths.setupPath, setup)
		write(paths.orchestrationPath, { ...orchestration, followUps: [followUp] })

		await expect(readReviewOrchestrationState(outputDir)).rejects.toThrow("invalid phase, execution, or agent metadata")
	})
})
