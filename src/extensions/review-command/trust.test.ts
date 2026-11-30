import { describe, expect, it, vi } from "vitest"
import { createCommandContext } from "../__mocks__/context.js"
import {
	decideReviewTrust,
	REVIEW_TRUST_CHOICES,
	type ReviewTargetTrust,
	type ReviewTrustInput,
	resolveReviewTrust,
	reviewTrustPrompt,
} from "./trust.js"

const localTargets: Array<{ name: string; target: ReviewTargetTrust }> = [
	{ name: "working tree", target: { kind: "local" } },
	{ name: "local branch", target: { kind: "local" } },
]

function input(overrides: Partial<ReviewTrustInput> = {}): ReviewTrustInput {
	return {
		invocation: "interactive",
		target: { kind: "local" },
		projectTrusted: true,
		...overrides,
	}
}

describe("review change-trust decision table", () => {
	it.each(localTargets)("executes a trusted project's $name without a prompt", ({ target }) => {
		expect(decideReviewTrust(input({ target }))).toEqual({ action: "execute", basis: "trusted-local" })
	})

	it.each(localTargets)("asks for an untrusted project's $name", ({ target }) => {
		expect(decideReviewTrust(input({ target, projectTrusted: false }))).toEqual({
			action: "ask",
			basis: "project-untrusted",
		})
	})

	it.each([
		{ repositoryRelation: "same", action: "execute", basis: "same-repository" },
		{ repositoryRelation: "fork", action: "ask", basis: "fork" },
		{ repositoryRelation: "unknown", action: "ask", basis: "unknown-provenance" },
	] as const)("handles a trusted provider target with $repositoryRelation provenance", (expected) => {
		expect(
			decideReviewTrust(
				input({
					target: { kind: "provider", repositoryRelation: expected.repositoryRelation },
				}),
			),
		).toEqual({ action: expected.action, basis: expected.basis })
	})

	it("asks for untrusted provider targets even when provenance is same-repository", () => {
		expect(
			decideReviewTrust(input({ projectTrusted: false, target: { kind: "provider", repositoryRelation: "same" } })),
		).toEqual({ action: "ask", basis: "project-untrusted" })
	})

	it.each(localTargets)("keeps plain headless $name static without --trust-change", ({ target }) => {
		for (const projectTrusted of [true, false]) {
			expect(decideReviewTrust(input({ invocation: "plain-headless", target, projectTrusted }))).toEqual({
				action: "static",
				basis: "plain-headless-default",
			})
		}
	})

	it.each(localTargets)("executes plain headless $name with --trust-change", ({ target }) => {
		for (const projectTrusted of [true, false]) {
			expect(
				decideReviewTrust(input({ invocation: "plain-headless", target, projectTrusted, trustChange: true })),
			).toEqual({ action: "execute", basis: "trust-change" })
		}
	})

	it("executes manifest runs without a project or provenance gate", () => {
		expect(
			decideReviewTrust(
				input({
					invocation: "manifest",
					projectTrusted: false,
					target: { kind: "provider", repositoryRelation: "unknown" },
				}),
			),
		).toEqual({ action: "execute", basis: "manifest" })
	})

	it.each([
		{ invocation: "interactive", trustChange: false },
		{ invocation: "plain-headless", trustChange: true },
		{ invocation: "manifest", trustChange: false },
	] as const)("keeps Plan static for $invocation regardless of assertions", (invocation) => {
		for (const projectTrusted of [true, false]) {
			expect(decideReviewTrust(input({ ...invocation, projectTrusted, planMode: true }))).toEqual({
				action: "static",
				basis: "plan",
			})
		}
	})
})

describe("interactive review trust resolution", () => {
	it("runs after the exact run-code choice and prompts once", async () => {
		const ctx = createCommandContext()
		ctx.ui.select = vi.fn(async () => REVIEW_TRUST_CHOICES[0])
		const request = input({ projectTrusted: false })

		await expect(resolveReviewTrust(ctx, request, "local working tree")).resolves.toMatchObject({
			execution: "execute",
			basis: "prompt-approved",
		})
		expect(ctx.ui.select).toHaveBeenCalledOnce()
		const [title, choices] = vi.mocked(ctx.ui.select).mock.calls[0] ?? []
		expect(title).toBe(reviewTrustPrompt(request, "local working tree"))
		expect(title).toContain("This project is not trusted. Run repository code in this exact change?")
		expect(title).toContain("Standard session permission modes, allow/deny rules, hard blocks, and parent prompts")
		expect(choices).toEqual([...REVIEW_TRUST_CHOICES])
		expect(choices).not.toContain(expect.stringMatching(/always/i))
	})

	it.each([
		{ choice: REVIEW_TRUST_CHOICES[1], basis: "prompt-declined" },
		{ choice: REVIEW_TRUST_CHOICES[2], basis: "prompt-cancelled" },
		{ choice: undefined, basis: "prompt-cancelled" },
	])("stays static after prompt result $choice", async ({ choice, basis }) => {
		const ctx = createCommandContext()
		ctx.ui.select = vi.fn(async () => choice)
		await expect(resolveReviewTrust(ctx, input({ projectTrusted: false }), "local branch")).resolves.toMatchObject({
			execution: "static",
			basis,
		})
	})

	it("stays static without a prompt surface", async () => {
		const ctx = createCommandContext()
		ctx.hasUI = false
		ctx.ui.select = vi.fn()
		await expect(resolveReviewTrust(ctx, input({ projectTrusted: false }), "local branch")).resolves.toMatchObject({
			execution: "static",
			basis: "prompt-unavailable",
		})
		expect(ctx.ui.select).not.toHaveBeenCalled()
	})

	it("stays static when the prompt fails", async () => {
		const ctx = createCommandContext()
		ctx.ui.select = vi.fn(async () => {
			throw new Error("cancelled")
		})
		await expect(resolveReviewTrust(ctx, input({ projectTrusted: false }), "local branch")).resolves.toMatchObject({
			execution: "static",
			basis: "prompt-unavailable",
		})
	})

	it("uses exact fork and unknown-provenance wording", () => {
		expect(
			reviewTrustPrompt(input({ target: { kind: "provider", repositoryRelation: "fork" } }), "Provider change"),
		).toContain("This contribution comes from a fork. Run repository code while reviewing this exact change?")
		expect(
			reviewTrustPrompt(input({ target: { kind: "provider", repositoryRelation: "unknown" } }), "Provider change"),
		).toContain("The source repository cannot be determined. Run repository code while reviewing this exact change?")
	})
})
