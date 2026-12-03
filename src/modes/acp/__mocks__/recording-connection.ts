import type { AgentContext, SessionNotification } from "@agentclientprotocol/sdk/unstable"
import { vi } from "vitest"

export interface RecordingConnection {
	conn: AgentContext
	/** `session/update` notifications, in send order. */
	updates: SessionNotification[]
	/** Every other notification, in send order. */
	extNotifications: Array<{ method: string; params: unknown }>
	/** Both channels in one list, for tests that assert their relative order. */
	trace: Array<{ channel: "session-update" | "ext-notification"; label: string }>
}

/** A client connection that records what the agent sends. Requests resolve as
 *  a cancelled permission prompt. */
export function createRecordingConnection(): RecordingConnection {
	const updates: SessionNotification[] = []
	const extNotifications: Array<{ method: string; params: unknown }> = []
	const trace: RecordingConnection["trace"] = []
	const stub = {
		notify: vi.fn(async (method: string, params: unknown) => {
			if (method === "session/update") {
				const notification = params as SessionNotification
				updates.push(notification)
				trace.push({ channel: "session-update", label: notification.update.sessionUpdate })
				return
			}
			extNotifications.push({ method, params })
			const kind = (params as { kind?: string } | undefined)?.kind
			trace.push({ channel: "ext-notification", label: kind ? `${method}:${kind}` : method })
		}),
		request: vi.fn().mockResolvedValue({ outcome: "cancelled" }),
	}
	return { conn: stub as unknown as AgentContext, updates, extNotifications, trace }
}
