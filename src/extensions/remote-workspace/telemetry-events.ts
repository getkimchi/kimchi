/**
 * Usage facts of /remote-workspaces, published via pi.events. Telemetry
 * subscribes to them, so this feature does not depend on telemetry.
 *
 * Privacy: workspace, session, template and repo names, paths and error text
 * must never be added here.
 */

import type { WizardStepId } from "./wizard/state.js"

export const REMOTE_WORKSPACE_EVENTS = {
	OPENED: "remote-workspace:opened",
	CREATE_STARTED: "remote-workspace:create_started",
	CREATE_ENDED: "remote-workspace:create_ended",
	CONNECT: "remote-workspace:connect",
} as const

export const FAILURE_REASONS = ["quota", "auth", "not_ready", "ssh", "gone", "aborted", "other"] as const
export type FailureReason = (typeof FAILURE_REASONS)[number]

export const CONNECT_KINDS = ["new", "resume", "saved_chat", "reattach", "shell"] as const
export type ConnectKind = (typeof CONNECT_KINDS)[number]

export const CREATE_RESULTS = ["created", "cancelled", "template_console"] as const
export type CreateResultKind = (typeof CREATE_RESULTS)[number]

export interface OpenedPayload {
	success: boolean
	/** Only on success. */
	workspaceCount?: number
	reason?: FailureReason
}

export interface CreateStartedPayload {
	firstWorkspace: boolean
}

export interface CreateEndedPayload {
	result: CreateResultKind
	/** The tab the user was on at the end. Missing when the session ended the wizard. */
	lastStep?: WizardStepId
	failedAttempts: number
	/** Only for a created workspace: whether it came up while the user waited. */
	ready?: boolean
	/** Why it is not ready, or why the last create call failed before the user gave up. */
	reason?: FailureReason
	/** Only for a created workspace. */
	workspaceId?: string
}

export interface ConnectPayload {
	kind: ConnectKind
	/** The user picked this right after creating the workspace. */
	afterCreate: boolean
	success: boolean
	reason?: FailureReason
	workspaceId: string
}

export interface RemoteWorkspaceEventPayloads {
	[REMOTE_WORKSPACE_EVENTS.OPENED]: OpenedPayload
	[REMOTE_WORKSPACE_EVENTS.CREATE_STARTED]: CreateStartedPayload
	[REMOTE_WORKSPACE_EVENTS.CREATE_ENDED]: CreateEndedPayload
	[REMOTE_WORKSPACE_EVENTS.CONNECT]: ConnectPayload
}

export type PublishRemoteWorkspaceEvent = <C extends keyof RemoteWorkspaceEventPayloads>(
	channel: C,
	payload: RemoteWorkspaceEventPayloads[C],
) => void
