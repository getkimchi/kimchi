/**
 * A remote run's permission requests, asked in the local session that runs it.
 *
 * Remote sessions run in yolo mode, so a request means something is off: it is asked through the local session's
 * parent surface, as a local subagent's call is, and nothing is approved without an answer.
 */

import type { RequestPermissionResponse } from "@agentclientprotocol/sdk/unstable"
import type { AcpSessionCallbacks, AcpSessionClientOptions } from "../../../sandbox/worker/acp-client.js"
import { parseToolCallId } from "../../../sandbox/worker/acp-protocol.js"
import { getParentSurface } from "../../permissions/parent-surface-registry.js"
import type { EscalatedCallStatus, PermissionChoice } from "../../permissions/prompter.js"
import type { ApprovalOutcome } from "../../permissions/prompts.js"

/** The remote run whose calls are asked about. */
export interface RemoteRun {
	/** The local session that asks its user; without it every request is refused. */
	parentSessionId: string | undefined
	/** One per remote session: two runs can send the same call ID, and the parent keeps their requests apart by it. */
	id: string
	/** The sandbox folder the call's paths belong to. */
	cwd: string
}

export interface RemoteApprovals {
	/** Undefined without a parent session: the client then refuses every request. */
	onPermissionRequest: AcpSessionClientOptions["onPermissionRequest"]
	/** The run's tool activity: an allowed call's card ends when the call does. */
	onToolActivity: NonNullable<AcpSessionCallbacks["onToolActivity"]>
	/** The run is over: an allowed call whose end never arrived did not complete. */
	close(): void
}

const CANCELLED: RequestPermissionResponse = { outcome: { outcome: "cancelled" } }

// Only a yes or a no goes back: a remembered rule would land in the local session, which never runs the call.
const CHOICES: PermissionChoice[] = [
	{ kind: "allow-once", label: "Yes — just this call" },
	{ kind: "deny", label: "No" },
]

/** The option a decision selects; undefined when none was made. One that is not plainly a yes refuses the call. */
function optionKind(outcome: ApprovalOutcome): "allow_once" | "reject_once" | undefined {
	if (outcome.kind === "aborted" || outcome.kind === "denied-by-client") return undefined
	return outcome.kind.startsWith("allow") ? "allow_once" : "reject_once"
}

export function remoteApprovals(run: RemoteRun): RemoteApprovals {
	const { parentSessionId } = run
	// Calls allowed and not yet ended. A parent that keeps a card per call (ACP) is told where each one stands, as a
	// local subagent tells it; the answer alone never closes a card.
	const running = new Set<string>()
	const report = (toolCallId: string, status: EscalatedCallStatus) => {
		if (status !== "running") running.delete(toolCallId)
		if (parentSessionId)
			getParentSurface(parentSessionId)?.reportEscalatedCall?.({ toolCallId, agentId: run.id, status })
	}
	return {
		onPermissionRequest: parentSessionId
			? async ({ toolCall, options }, signal) => {
					// Looked up per request: the surface is replaced when the session restarts.
					const requestPermission = getParentSurface(parentSessionId)?.requestPermission
					if (!requestPermission) return CANCELLED
					const { toolCallId, rawInput } = toolCall
					let outcome: ApprovalOutcome
					try {
						outcome = await requestPermission({
							toolCallId,
							// Same order as the tool activity the client reports: the ID names the tool, the title describes it.
							toolName: parseToolCallId(toolCallId)?.toolName ?? toolCall.title ?? toolCall.kind ?? "tool",
							input:
								rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)
									? (rawInput as Record<string, unknown>)
									: {},
							choices: CHOICES,
							signal,
							origin: { persona: "remote worker", agentId: run.id },
							cwd: run.cwd,
							remote: true,
						})
					} catch {
						// Shown and then dropped (a timeout, a closed client): refused, so a card it opened ends too.
						report(toolCallId, "failed")
						return CANCELLED
					}
					const kind = optionKind(outcome)
					const option = kind && options.find((candidate) => candidate.kind === kind)
					if (option?.kind === "allow_once") {
						running.add(toolCallId)
						report(toolCallId, "running")
					} else report(toolCallId, "failed")
					return option ? { outcome: { outcome: "selected", optionId: option.optionId } } : CANCELLED
				}
			: undefined,
		onToolActivity: ({ toolCallId, status }) => {
			if (toolCallId === undefined || !running.has(toolCallId)) return
			if (status === "completed" || status === "failed") report(toolCallId, status)
		},
		close: () => {
			for (const toolCallId of [...running]) report(toolCallId, "failed")
		},
	}
}
