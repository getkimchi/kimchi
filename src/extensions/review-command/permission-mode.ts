import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent"
import {
	getInitialPermissionMode,
	getPermissionMode,
	type InitialPermissionModeResolution,
} from "../permissions/mode-controller.js"
import { getAllowedModes } from "../permissions/policy.js"
import type { PermissionMode, PermissionModeState } from "../permissions/types.js"

export interface ReviewPermissionModeRequest {
	current: PermissionModeState
	initial?: InitialPermissionModeResolution
	explicit: boolean
}

export type ReviewPermissionModeSelection =
	| { kind: "inherit"; explicit: true }
	| { kind: "override"; explicit: false; mode: "auto" | "default"; notice: string }
	| { kind: "static"; explicit: false; basis: "no-executing-mode" }
	| { kind: "error"; explicit: false; message: string }

function sameModeState(left: PermissionModeState, right: PermissionModeState): boolean {
	return left.mode === right.mode && left.source === right.source && left.initiatedBy === right.initiatedBy
}

/** A policy-clamped startup value is not the user's choice of the clamped mode.
 * A later user-runtime change is explicit even when this session began implicitly. */
export function isExplicitReviewPermissionMode(
	current: PermissionModeState,
	initial?: InitialPermissionModeResolution,
): boolean {
	if (initial && sameModeState(current, initial.state)) return initial.explicit
	return current.initiatedBy === "user" && current.source !== "config"
}

export function createReviewPermissionModeRequest(
	current: PermissionModeState,
	initial?: InitialPermissionModeResolution,
): ReviewPermissionModeRequest {
	return { current, initial, explicit: isExplicitReviewPermissionMode(current, initial) }
}

export function reviewPermissionModeRequest(ctx: ExtensionCommandContext): ReviewPermissionModeRequest {
	const sessionId = ctx.sessionManager.getSessionId()
	const initial = getInitialPermissionMode(sessionId)
	const current = getPermissionMode(sessionId) ?? { mode: "default", source: "config", initiatedBy: "user" }
	return createReviewPermissionModeRequest(current, initial)
}

/** Select only the reviewer workers' mode. Explicit modes stay live-inherited;
 * implicit execution gets a review-scoped override and never picks yolo. */
export function selectExecutingReviewPermissionMode(
	request: Pick<ReviewPermissionModeRequest, "current" | "initial" | "explicit">,
	allowedModes: ReadonlySet<PermissionMode> = getAllowedModes(),
): ReviewPermissionModeSelection {
	if (request.explicit) return { kind: "inherit", explicit: true }
	for (const mode of ["auto", "default"] as const) {
		if (!allowedModes.has(mode)) continue
		return {
			kind: "override",
			explicit: false,
			mode,
			notice: `Review runs in "${mode}" mode (no mode was set; execution was granted for this change).`,
		}
	}
	if (allowedModes.has("yolo")) {
		return {
			kind: "error",
			explicit: false,
			message:
				"Review execution needs an explicitly chosen permission mode because organization policy allows only yolo for execution. Pass --yolo explicitly, or run the review without executing code.",
		}
	}
	return { kind: "static", explicit: false, basis: "no-executing-mode" }
}
