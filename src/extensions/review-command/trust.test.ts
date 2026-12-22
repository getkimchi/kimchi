import { afterEach, describe, expect, it, vi } from "vitest"
import { createCommandContext } from "../__mocks__/context.js"
import {
	announceReviewTrust,
	decideReviewTrust,
	REVIEW_TRUST_CHOICES,
	type ReviewTargetTrust,
	type ReviewTrustInput,
	resolveReviewTrust,
	reviewTrustPrompt,
} from "./trust.js"

afterEach(() => {
	vi.restoreAllMocks()
})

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

	it.each([
		{ name: "working tree", target: { kind: "local" }, action: "execute", basis: "trusted-local" },
		{ name: "local branch", target: { kind: "local" }, action: "execute", basis: "trusted-local" },
		{
			name: "same-repository provider change",
			target: { kind: "provider", repositoryRelation: "same" },
			action: "execute",
			basis: "same-repository",
		},
		{
			name: "fork provider change",
			target: { kind: "provider", repositoryRelation: "fork" },
			action: "static",
			basis: "fork",
		},
		{
			name: "unknown-provenance provider change",
			target: { kind: "provider", repositoryRelation: "unknown" },
			action: "static",
			basis: "unknown-provenance",
		},
	] as const)("handles a trusted plain-headless $name without --trust-change", (expected) => {
		expect(decideReviewTrust(input({ invocation: "plain-headless", target: expected.target }))).toEqual({
			action: expected.action,
			basis: expected.basis,
		})
	})

	it.each([
		"same",
		"fork",
		"unknown",
	] as const)("keeps an untrusted plain-headless provider %s target static without --trust-change", (repositoryRelation) => {
		expect(
			decideReviewTrust(
				input({
					invocation: "plain-headless",
					projectTrusted: false,
					target: { kind: "provider", repositoryRelation },
				}),
			),
		).toEqual({ action: "static", basis: "project-untrusted" })
	})

	it("keeps an untrusted plain-headless local target static without --trust-change", () => {
		expect(decideReviewTrust(input({ invocation: "plain-headless", projectTrusted: false }))).toEqual({
			action: "static",
			basis: "project-untrusted",
		})
	})

	it.each([
		{ kind: "local" },
		{ kind: "provider", repositoryRelation: "same" },
		{ kind: "provider", repositoryRelation: "fork" },
		{ kind: "provider", repositoryRelation: "unknown" },
	] as const)("executes plain headless $kind with --trust-change", (target) => {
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
		{ invocation: "manifest", trustChange: false },
	] as const)("keeps Plan static for $invocation regardless of assertions", (invocation) => {
		for (const projectTrusted of [true, false]) {
			expect(decideReviewTrust(input({ ...invocation, projectTrusted, planMode: true }))).toEqual({
				action: "static",
				basis: "plan",
			})
		}
	})

	it.each([
		{ name: "local", target: { kind: "local" } },
		{ name: "same repository", target: { kind: "provider", repositoryRelation: "same" } },
		{ name: "fork", target: { kind: "provider", repositoryRelation: "fork" } },
		{ name: "unknown provenance", target: { kind: "provider", repositoryRelation: "unknown" } },
	] as const)("keeps plain-headless Plan static for $name", ({ target }) => {
		for (const projectTrusted of [true, false]) {
			for (const trustChange of [false, true]) {
				expect(
					decideReviewTrust(
						input({ invocation: "plain-headless", target, projectTrusted, trustChange, planMode: true }),
					),
				).toEqual({ action: "static", basis: "plan" })
			}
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
			installAllowed: false,
		})
		expect(ctx.ui.select).toHaveBeenCalledOnce()
		const [title, choices] = vi.mocked(ctx.ui.select).mock.calls[0] ?? []
		expect(title).toBe(reviewTrustPrompt(request, "local working tree"))
		expect(title).toContain("This project is not trusted. Run repository code in this exact change?")
		expect(title).toContain("Standard session permission modes, allow/deny rules, hard blocks, and parent prompts")
		expect(choices).toEqual([
			"Run code for this change",
			"Run code and install dependencies",
			"Review without running code",
			"Cancel",
		])
		expect(choices).not.toContain(expect.stringMatching(/always/i))
	})

	it("grants install consent only for the run-and-install choice", async () => {
		const ctx = createCommandContext()
		ctx.ui.select = vi.fn(async () => REVIEW_TRUST_CHOICES[1])

		await expect(resolveReviewTrust(ctx, input({ projectTrusted: false }), "local branch")).resolves.toMatchObject({
			execution: "execute",
			basis: "prompt-approved",
			installAllowed: true,
		})
	})

	it("uses --allow-install for implied execution without adding a prompt", async () => {
		const ctx = createCommandContext()
		ctx.ui.select = vi.fn()
		const trusted = input({ allowInstall: true })

		await expect(resolveReviewTrust(ctx, trusted, "local branch")).resolves.toMatchObject({
			execution: "execute",
			basis: "trusted-local",
			installAllowed: true,
		})
		expect(ctx.ui.select).not.toHaveBeenCalled()
	})

	it("drops install consent for a static implied decision", async () => {
		const ctx = createCommandContext()
		await expect(
			resolveReviewTrust(
				ctx,
				input({ projectTrusted: false, invocation: "plain-headless", allowInstall: true }),
				"local",
			),
		).resolves.toMatchObject({ execution: "static", installAllowed: false })
	})

	it("stays static only for the explicit no-code choice", async () => {
		const ctx = createCommandContext()
		ctx.ui.select = vi.fn(async () => REVIEW_TRUST_CHOICES[2])
		await expect(resolveReviewTrust(ctx, input({ projectTrusted: false }), "local branch")).resolves.toMatchObject({
			execution: "static",
			basis: "prompt-declined",
			installAllowed: false,
		})
	})

	it.each([
		REVIEW_TRUST_CHOICES[3],
		undefined,
	])("cancels instead of reviewing after prompt result %s", async (choice) => {
		const ctx = createCommandContext()
		ctx.ui.select = vi.fn(async () => choice)
		await expect(resolveReviewTrust(ctx, input({ projectTrusted: false }), "local branch")).resolves.toMatchObject({
			execution: "cancelled",
			basis: "prompt-cancelled",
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

	it("uses an untrusted-project header for local prompts", () => {
		expect(reviewTrustPrompt(input({ projectTrusted: false }), "local working tree").split("\n")[0]).toBe(
			"Untrusted project: run code?",
		)
	})

	it("returns cancelled when the operation signal aborts the trust prompt", async () => {
		const ctx = createCommandContext()
		const controller = new AbortController()
		ctx.ui.select = vi.fn(async (_title, _choices, options) => {
			controller.abort(new Error("review cancelled"))
			options?.signal?.throwIfAborted()
			return undefined
		})
		await expect(
			resolveReviewTrust(ctx, input({ projectTrusted: false }), "external branch", controller.signal),
		).resolves.toMatchObject({ execution: "cancelled", basis: "prompt-cancelled" })
	})

	it("uses exact fork and external-provenance headers and wording", () => {
		const fork = reviewTrustPrompt(
			input({ target: { kind: "provider", repositoryRelation: "fork" } }),
			"Provider change",
		)
		expect(fork.split("\n")[0]).toBe("Fork contribution: run code?")
		expect(fork).toContain(
			"This contribution comes from a fork. Run repository code while reviewing this exact change?",
		)
		const external = reviewTrustPrompt(
			input({ target: { kind: "provider", repositoryRelation: "unknown" } }),
			"Provider change",
		)
		expect(external.split("\n")[0]).toBe("Indeterminate provenance: run code?")
		expect(external).toContain(
			"This target is outside the current project. Run repository code while reviewing this exact change?",
		)
	})
})

describe("static review notices", () => {
	it("stays silent for a cancelled review in interactive and print modes", () => {
		const ctx = createCommandContext()
		const error = vi.spyOn(console, "error").mockImplementation(() => {})

		for (const printMode of [false, true])
			announceReviewTrust(ctx, { execution: "cancelled", basis: "prompt-cancelled" }, printMode)

		expect(ctx.ui.notify).not.toHaveBeenCalled()
		expect(error).not.toHaveBeenCalled()
	})

	it("announces a cancelled review to ACP clients", () => {
		const ctx = createCommandContext()
		ctx.mode = "rpc"

		announceReviewTrust(ctx, { execution: "cancelled", basis: "prompt-cancelled" }, false)

		expect(ctx.ui.notify).toHaveBeenCalledExactlyOnceWith("Review cancelled.", "info")
	})

	it.each([
		{
			basis: "plan",
			message:
				"Plan mode is on, so this is a static review: reviewers read the code but won't run builds, tests or reproductions. Leave plan mode to run them.",
		},
		{
			basis: "prompt-unavailable",
			message:
				"Static review: the trust prompt could not be shown, so no repository code will be run. Retry in an interactive session to allow builds and tests.",
		},
	] as const)("announces the $basis reason and remedy at warning level", ({ basis, message }) => {
		const ctx = createCommandContext()

		announceReviewTrust(ctx, { execution: "static", basis }, false)

		expect(ctx.ui.notify).toHaveBeenCalledOnce()
		expect(ctx.ui.notify).toHaveBeenCalledWith(message, "warning")
	})

	it("writes print-mode notices to stderr without using the headless stdout fallback", () => {
		const ctx = createCommandContext()
		ctx.hasUI = false
		const log = vi.spyOn(console, "log").mockImplementation(() => {})
		const error = vi.spyOn(console, "error").mockImplementation(() => {})

		announceReviewTrust(
			ctx,
			{
				execution: "static",
				basis: "project-untrusted",
			},
			true,
		)

		expect(error).toHaveBeenCalledExactlyOnceWith(
			"Static review: the project is not trusted, so no repository code will be run. Pass --trust-change to allow builds and tests.",
		)
		expect(log).not.toHaveBeenCalled()
	})

	it("still reports an unavailable prompt through the non-print headless warning fallback", () => {
		const ctx = createCommandContext()
		ctx.hasUI = false
		const log = vi.spyOn(console, "log").mockImplementation(() => {})
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {})

		announceReviewTrust(ctx, { execution: "static", basis: "prompt-unavailable" }, false)

		expect(warn).toHaveBeenCalledExactlyOnceWith(
			"Static review: the trust prompt could not be shown, so no repository code will be run. Retry in an interactive session to allow builds and tests.",
		)
		expect(log).not.toHaveBeenCalled()
	})

	it.each([
		"prompt-declined",
		"prompt-cancelled",
	] as const)("does not repeat the user's explicit $basis choice", (basis) => {
		const ctx = createCommandContext()
		const log = vi.spyOn(console, "log").mockImplementation(() => {})
		const error = vi.spyOn(console, "error").mockImplementation(() => {})

		for (const printMode of [false, true]) announceReviewTrust(ctx, { execution: "static", basis }, printMode)

		expect(ctx.ui.notify).not.toHaveBeenCalled()
		expect(log).not.toHaveBeenCalled()
		expect(error).not.toHaveBeenCalled()
	})

	it.each([
		"manifest",
		"trust-change",
		"trusted-local",
		"same-repository",
		"prompt-approved",
	] as const)("emits nothing for the execute decision $basis", (basis) => {
		const ctx = createCommandContext()
		ctx.hasUI = false
		const log = vi.spyOn(console, "log").mockImplementation(() => {})
		const error = vi.spyOn(console, "error").mockImplementation(() => {})

		for (const printMode of [false, true]) announceReviewTrust(ctx, { execution: "execute", basis }, printMode)

		expect(ctx.ui.notify).not.toHaveBeenCalled()
		expect(log).not.toHaveBeenCalled()
		expect(error).not.toHaveBeenCalled()
	})
})
