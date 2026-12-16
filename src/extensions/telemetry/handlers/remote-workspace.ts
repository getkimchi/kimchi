/**
 * Translates the /remote-workspaces facts (remote-workspace/telemetry-events.ts)
 * into `remote_workspace.*` records. PostHog-only usage analytics.
 *
 * Privacy: every attribute is a boolean, a count, a value from a fixed list or
 * a workspace UUID. Anything else is dropped, so a name cannot leak by mistake.
 */

import {
	CONNECT_KINDS,
	type ConnectPayload,
	CREATE_RESULTS,
	type CreateEndedPayload,
	type CreateStartedPayload,
	FAILURE_REASONS,
	type OpenedPayload,
} from "../../remote-workspace/telemetry-events.js"
import type { WizardStepId } from "../../remote-workspace/wizard/state.js"
import type { TelemetryAttributes, TelemetryContext } from "../session-context.js"

export const REMOTE_WORKSPACE_OPENED_EVENT = "remote_workspace.opened"
export const REMOTE_WORKSPACE_CREATE_STARTED_EVENT = "remote_workspace.create_started"
export const REMOTE_WORKSPACE_CREATE_ENDED_EVENT = "remote_workspace.create_ended"
export const REMOTE_WORKSPACE_CONNECT_EVENT = "remote_workspace.connect"

const WIZARD_STEP_IDS: readonly WizardStepId[] = ["name", "template", "git", "credentials", "create"]
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

function isPayloadObject(raw: unknown): raw is Record<string, unknown> {
	return typeof raw === "object" && raw !== null
}

function isCount(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 0
}

function isOneOf<T extends string>(allowed: readonly T[], value: unknown): value is T {
	return allowed.some((item) => item === value)
}

function reasonAttr(reason: unknown): TelemetryAttributes {
	return isOneOf(FAILURE_REASONS, reason) ? { reason } : {}
}

function workspaceIdAttr(id: unknown): TelemetryAttributes {
	return typeof id === "string" && UUID.test(id) ? { workspace_id: id } : {}
}

export function handleRemoteWorkspaceOpened(tm: TelemetryContext, raw: unknown): void {
	const payload = raw as Partial<OpenedPayload> | undefined
	if (!isPayloadObject(payload) || typeof payload.success !== "boolean") return
	tm.emit(REMOTE_WORKSPACE_OPENED_EVENT, {
		success: payload.success,
		...(isCount(payload.workspaceCount) ? { workspace_count: payload.workspaceCount } : {}),
		...reasonAttr(payload.reason),
	})
}

export function handleRemoteWorkspaceCreateStarted(tm: TelemetryContext, raw: unknown): void {
	const payload = raw as Partial<CreateStartedPayload> | undefined
	if (!isPayloadObject(payload) || typeof payload.firstWorkspace !== "boolean") return
	tm.emit(REMOTE_WORKSPACE_CREATE_STARTED_EVENT, { first_workspace: payload.firstWorkspace })
}

export function handleRemoteWorkspaceCreateEnded(tm: TelemetryContext, raw: unknown): void {
	const payload = raw as Partial<CreateEndedPayload> | undefined
	if (!isPayloadObject(payload)) return
	if (!isOneOf(CREATE_RESULTS, payload.result) || !isCount(payload.failedAttempts)) return
	tm.emit(REMOTE_WORKSPACE_CREATE_ENDED_EVENT, {
		result: payload.result,
		failed_attempts: payload.failedAttempts,
		...(isOneOf(WIZARD_STEP_IDS, payload.lastStep) ? { last_step: payload.lastStep } : {}),
		...(typeof payload.ready === "boolean" ? { ready: payload.ready } : {}),
		...reasonAttr(payload.reason),
		...workspaceIdAttr(payload.workspaceId),
	})
}

export function handleRemoteWorkspaceConnect(tm: TelemetryContext, raw: unknown): void {
	const payload = raw as Partial<ConnectPayload> | undefined
	if (!isPayloadObject(payload) || !isOneOf(CONNECT_KINDS, payload.kind)) return
	if (typeof payload.afterCreate !== "boolean" || typeof payload.success !== "boolean") return
	tm.emit(REMOTE_WORKSPACE_CONNECT_EVENT, {
		kind: payload.kind,
		after_create: payload.afterCreate,
		success: payload.success,
		...reasonAttr(payload.reason),
		...workspaceIdAttr(payload.workspaceId),
	})
}
