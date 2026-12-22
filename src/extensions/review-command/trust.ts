import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent"
import { notifyUser } from "../../utils/notify-user.js"
import { getPermissionMode } from "../permissions/mode-controller.js"

/** Provider metadata proves same/fork provenance when possible. Missing
 * identity and every cached external repository use the unknown relation. */
export type ReviewRepositoryRelation = "same" | "fork" | "unknown"
export type ReviewTargetTrust = { kind: "local" } | { kind: "provider"; repositoryRelation: ReviewRepositoryRelation }
export type ReviewTrustInvocation = "interactive" | "plain-headless" | "manifest"
export type ReviewTrustAction = "execute" | "ask" | "static"
export type ReviewTrustBasis =
	| "plan"
	| "manifest"
	| "trust-change"
	| "trusted-local"
	| "same-repository"
	| "project-untrusted"
	| "fork"
	| "unknown-provenance"
	| "prompt-approved"
	| "prompt-declined"
	| "prompt-cancelled"
	| "prompt-unavailable"
	| "no-executing-mode"

export interface ReviewTrustInput {
	invocation: ReviewTrustInvocation
	target: ReviewTargetTrust
	projectTrusted: boolean
	planMode?: boolean
	trustChange?: boolean
	allowInstall?: boolean
}

export interface ReviewTrustDecision {
	action: ReviewTrustAction
	basis: ReviewTrustBasis
}

export interface ResolvedReviewTrust extends ReviewTrustInput {
	execution: "execute" | "static" | "cancelled"
	basis: ReviewTrustBasis
	/** True only when execution and dependency-install consent were both granted. */
	installAllowed: boolean
}

export const REVIEW_TRUST_CHOICES = [
	"Run code for this change",
	"Run code and install dependencies",
	"Review without running code",
	"Cancel",
] as const

/** Select the change-level capability before any reviewer or setup command.
 * This is deliberately independent of individual worker tool permissions. */
export function decideReviewTrust(input: ReviewTrustInput): ReviewTrustDecision {
	if (input.planMode) return { action: "static", basis: "plan" }
	if (input.invocation === "manifest") return { action: "execute", basis: "manifest" }
	if (input.invocation === "plain-headless") {
		if (input.trustChange) return { action: "execute", basis: "trust-change" }
		if (!input.projectTrusted) return { action: "static", basis: "project-untrusted" }
		if (input.target.kind === "local") return { action: "execute", basis: "trusted-local" }
		if (input.target.repositoryRelation === "same") return { action: "execute", basis: "same-repository" }
		return {
			action: "static",
			basis: input.target.repositoryRelation === "fork" ? "fork" : "unknown-provenance",
		}
	}
	if (!input.projectTrusted) return { action: "ask", basis: "project-untrusted" }
	if (input.target.kind === "local") return { action: "execute", basis: "trusted-local" }
	if (input.target.repositoryRelation === "same") return { action: "execute", basis: "same-repository" }
	return {
		action: "ask",
		basis: input.target.repositoryRelation === "fork" ? "fork" : "unknown-provenance",
	}
}

function trustHeader(input: ReviewTrustInput): string {
	if (!input.projectTrusted) return "Untrusted project: run code?"
	if (input.target.kind === "provider" && input.target.repositoryRelation === "fork") {
		return "Fork contribution: run code?"
	}
	if (input.target.kind === "provider" && input.target.repositoryRelation === "unknown") {
		return "Indeterminate provenance: run code?"
	}
	return "Run repository code for this change?"
}

function trustQuestion(input: ReviewTrustInput): string {
	if (!input.projectTrusted) return "This project is not trusted. Run repository code in this exact change?"
	if (input.target.kind === "provider" && input.target.repositoryRelation === "fork") {
		return "This contribution comes from a fork. Run repository code while reviewing this exact change?"
	}
	return "This target is outside the current project. Run repository code while reviewing this exact change?"
}

/** Public prompt text shared by interactive frontends. `change` is coordinator
 * metadata (for example a local target description or a future provider title
 * and URL), never instructions loaded from the reviewed checkout. */
export function reviewTrustPrompt(input: ReviewTrustInput, change: string): string {
	return [
		trustHeader(input),
		`Change: ${change}`,
		`Project: ${input.projectTrusted ? "trusted" : "untrusted"}`,
		"",
		trustQuestion(input),
		"",
		"Repository code may run with normal network, user caches, toolchains, and environment access. Dependency installation requires its own consent or a sandbox. Standard session permission modes, allow/deny rules, hard blocks, and parent prompts still apply.",
	].join("\n")
}

export function isPlanReview(ctx: ExtensionCommandContext): boolean {
	return getPermissionMode(ctx.sessionManager.getSessionId())?.mode === "plan"
}

/** Resolve one prompt for one review. Only the explicit no-code choice is
 * static; cancellation stops the command and prompt failures stay safe/static. */
export async function resolveReviewTrust(
	ctx: ExtensionCommandContext,
	input: ReviewTrustInput,
	change: string,
	signal?: AbortSignal,
): Promise<ResolvedReviewTrust> {
	const decision = decideReviewTrust(input)
	if (decision.action === "execute" || decision.action === "static") {
		return {
			...input,
			execution: decision.action,
			basis: decision.basis,
			installAllowed: decision.action === "execute" && input.allowInstall === true,
		}
	}
	if (signal?.aborted) return { ...input, execution: "cancelled", basis: "prompt-cancelled", installAllowed: false }
	if (!ctx.hasUI) return { ...input, execution: "static", basis: "prompt-unavailable", installAllowed: false }
	try {
		const choice = await ctx.ui.select(reviewTrustPrompt(input, change), [...REVIEW_TRUST_CHOICES], { signal })
		if (signal?.aborted) return { ...input, execution: "cancelled", basis: "prompt-cancelled", installAllowed: false }
		if (choice === REVIEW_TRUST_CHOICES[0]) {
			return { ...input, execution: "execute", basis: "prompt-approved", installAllowed: input.allowInstall === true }
		}
		if (choice === REVIEW_TRUST_CHOICES[1]) {
			return { ...input, execution: "execute", basis: "prompt-approved", installAllowed: true }
		}
		if (choice === REVIEW_TRUST_CHOICES[2])
			return { ...input, execution: "static", basis: "prompt-declined", installAllowed: false }
		return { ...input, execution: "cancelled", basis: "prompt-cancelled", installAllowed: false }
	} catch {
		if (signal?.aborted) return { ...input, execution: "cancelled", basis: "prompt-cancelled", installAllowed: false }
		return { ...input, execution: "static", basis: "prompt-unavailable", installAllowed: false }
	}
}

const STATIC_REVIEW_NOTICES: Partial<Record<ReviewTrustBasis, string>> = {
	plan: "Plan mode is on, so this is a static review: reviewers read the code but won't run builds, tests or reproductions. Leave plan mode to run them.",
	"prompt-unavailable":
		"Static review: the trust prompt could not be shown, so no repository code will be run. Retry in an interactive session to allow builds and tests.",
	"project-untrusted":
		"Static review: the project is not trusted, so no repository code will be run. Pass --trust-change to allow builds and tests.",
	fork: "Static review: the change comes from a fork, so no repository code will be run. Pass --trust-change to allow builds and tests.",
	"unknown-provenance":
		"Static review: the source repository cannot be determined, so no repository code will be run. Pass --trust-change to allow builds and tests.",
	"no-executing-mode":
		"Static review: organization policy allows no executing permission mode, so no repository code will be run.",
}

export function announceReviewNotice(
	ctx: Pick<ExtensionCommandContext, "hasUI" | "ui">,
	message: string,
	printMode: boolean,
): void {
	if (printMode) console.error(message)
	else notifyUser(ctx, message, "info")
}

/** Announce static and cancelled decisions; a printed trust prompt is never interactive. */
export function announceReviewTrust(
	ctx: Pick<ExtensionCommandContext, "hasUI" | "mode" | "ui">,
	trust: Pick<ResolvedReviewTrust, "execution" | "basis">,
	printMode: boolean,
): void {
	if (trust.execution === "cancelled") {
		if (ctx.mode !== "tui" && !printMode) notifyUser(ctx, "Review cancelled.", "info")
		return
	}
	if (trust.execution !== "static") return
	const message = STATIC_REVIEW_NOTICES[trust.basis]
	if (!message) return
	if (printMode) {
		console.error(message)
		return
	}
	notifyUser(ctx, message, "warning")
}
