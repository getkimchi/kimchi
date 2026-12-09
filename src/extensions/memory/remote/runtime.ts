/**
 * Remote memory runtime — the explicitly selected hosted alternative to the
 * Local extension.
 *
 * Local is never imported as a fallback here: recall goes only to
 * LookupFactsForPrompt and capture goes only to the in-memory ingest
 * scheduler. Server responses are presented as-is (server-final order and
 * text); no d3, embedding, diversity or scoring code runs on this path.
 */

import { randomUUID } from "node:crypto"
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent"
import { MEMORY_STATUS_KEY } from "../../../components/memory-status.js"
import { isResourceEnabled } from "../../../resources/store.js"
import { markHarnessSteer } from "../../steer-marker.js"
import { describeMemoryBackendSelection, resolveMemoryBackendSelection } from "../backend-selection.js"
import {
	MEMORY_PRE_REQUEST_TIMEOUT_MS,
	MEMORY_REMOTE_RESOURCE_ID,
	MEMORY_RESOURCE_ID,
	MEMORY_SEARCH_TIMEOUT_MS,
	MEMORY_STEP_RECALL_INTERVAL,
} from "../config.js"
import { registerMemoryFlag } from "../flag.js"
import { factKey } from "../inject.js"
import { memoryProcessEnabled } from "../session-eligibility.js"
import { getSessionMemoryOverride, setSessionMemoryOverride } from "../session-toggle.js"
import { createMemorySearchTool } from "../tools.js"
import { RemoteCapture } from "./capture.js"
import { createHttpRemoteMemoryGateway, type RemoteMemoryGateway } from "./gateway.js"
import { InMemoryIngestScheduler } from "./ingest-scheduler.js"
import { resolveRemoteProjectId } from "./project-id.js"
import { remoteDigestSection, remoteSteerBody, remoteToolResult } from "./recall-composer.js"
import { strictRedactForRemote } from "./redaction.js"
import { createRemoteSearcher, type RemoteSearcher } from "./searcher.js"

export interface RemoteMemoryExtensionDeps {
	createGateway?: () => RemoteMemoryGateway
	redact?: (text: string) => Promise<string>
	captureSessionId?: string
	overrideSessionKey?: object
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
	return new Promise<T | null>((resolve, reject) => {
		const timer = setTimeout(() => resolve(null), ms)
		timer.unref?.()
		promise.then(
			(value) => {
				clearTimeout(timer)
				resolve(value)
			},
			(err) => {
				clearTimeout(timer)
				reject(err)
			},
		)
	})
}

export function createRemoteMemoryExtension(deps: RemoteMemoryExtensionDeps = {}): (pi: ExtensionAPI) => void {
	return function remoteMemoryExtension(pi: ExtensionAPI): void {
		registerMemoryFlag(pi)
		if (!memoryProcessEnabled()) return

		const captureId = deps.captureSessionId ?? randomUUID()
		const gateway = (deps.createGateway ?? createHttpRemoteMemoryGateway)()
		const scheduler = new InMemoryIngestScheduler({ gateway })
		const redact = deps.redact ?? strictRedactForRemote

		let sessionKey: object | undefined = deps.overrideSessionKey
		let digest: { text: string; rawTexts: string[] } | null | undefined
		let capture: RemoteCapture | undefined
		let searcher: RemoteSearcher | undefined
		let sessionCwd: string | undefined
		let projectId: string | null | undefined
		let lastActive: boolean | undefined
		let recallNotified = false
		let stepCount = 0
		let lastRecallAtStep = 0
		const deliveredKeys = new Set<string>()
		const deliveredFacts: string[] = []

		const memoryActive = (): boolean =>
			sessionKey === undefined ? true : (getSessionMemoryOverride(sessionKey) ?? true)

		/**
		 * Canonical project identity for Remote calls: git origin owner/name,
		 * else `local/<machine-hash>/<path-hash>`. The hosted lookup requires a
		 * project id, so a missing identity is a hard, visible failure — never
		 * an empty selector that silently queries another project.
		 */
		const remoteProjectId = (): string => {
			if (projectId === undefined) projectId = resolveRemoteProjectId(sessionCwd ?? "")
			if (!projectId) {
				throw new Error("Remote memory needs a project identity (git origin or machine/path)")
			}
			return projectId
		}

		const ensureSearcher = (): RemoteSearcher => {
			if (!searcher) {
				searcher = createRemoteSearcher({
					lookup: (input) => gateway.lookupFactsForPrompt(input),
					projectId: remoteProjectId(),
					deliveredFactKeys: () => [...deliveredKeys],
				})
			}
			return searcher
		}

		const ensureCapture = (): RemoteCapture => {
			if (!capture) {
				const id = remoteProjectId()
				capture = new RemoteCapture({
					sessionId: captureId,
					scope: id,
					projectId: id,
					scheduler,
					redact,
				})
			}
			return capture
		}

		const setStatus = (ctx: ExtensionContext): void => {
			if (!ctx.hasUI) return
			ctx.ui.setStatus(MEMORY_STATUS_KEY, deliveredFacts.length > 0 ? String(deliveredFacts.length) : undefined)
			if (!recallNotified && deliveredFacts.length > 0) {
				recallNotified = true
				ctx.ui.notify(
					`Recalled ${deliveredFacts.length} ${deliveredFacts.length === 1 ? "memory" : "memories"}`,
					"info",
				)
			}
		}

		const recordDelivered = (rawTexts: readonly string[]): void => {
			for (const raw of rawTexts) {
				deliveredKeys.add(factKey(raw))
				deliveredFacts.push(raw)
			}
		}

		const deliver = (facts: Awaited<ReturnType<RemoteSearcher["progressiveRecall"]>>): number => {
			const body = remoteSteerBody(facts)
			if (!body) return 0
			pi.sendMessage(
				{
					customType: "memory-recall",
					content: [{ type: "text", text: markHarnessSteer(body) }],
					display: false,
				},
				{ deliverAs: "steer", triggerTurn: false },
			)
			recordDelivered(facts.map((fact) => fact.fact.text))
			return facts.length
		}

		const progressive = async (query: string, extra: readonly string[]): Promise<void> => {
			if (!memoryActive()) return
			const facts = await withTimeout(ensureSearcher().progressiveRecall(query, extra), MEMORY_SEARCH_TIMEOUT_MS)
			if (!facts || !memoryActive()) return
			deliver(facts)
		}

		const overviewText = (): string => {
			const selection = resolveMemoryBackendSelection({
				localEnabled: isResourceEnabled(MEMORY_RESOURCE_ID),
				remoteEnabled: isResourceEnabled(MEMORY_REMOTE_RESOURCE_ID),
				processEnabled: memoryProcessEnabled(),
				remoteCapable: true,
			})
			const view = scheduler.view()
			return [
				"Memory: Remote (hosted)",
				describeMemoryBackendSelection(selection),
				`Queued (not yet accepted): ${view.queued}`,
				`Retrying: ${view.retrying}`,
				`Accepted by the server (not facts committed): ${view.accepted}`,
				`Failed deliveries: ${view.failed}`,
				"Accepted spans are processed by the server queue; a restart can lose unsent spans and no fact count is claimed.",
			].join("\n")
		}

		pi.on("before_agent_start", async (event, ctx) => {
			if (event.messageType !== "user") return
			sessionKey ??= ctx.sessionManager
			sessionCwd ??= ctx.cwd
			const active = memoryActive()
			if (active !== lastActive) {
				if (lastActive !== undefined) {
					digest = undefined
					deliveredKeys.clear()
					deliveredFacts.length = 0
					setStatus(ctx)
				}
				lastActive = active
			}
			if (!active) return

			const captureRuntime = ensureCapture()
			if (!captureRuntime.active) captureRuntime.activate(ctx.sessionManager.getEntries())
			void captureRuntime.capture(ctx.sessionManager.getEntries()).catch((err: unknown) => {
				console.error("[memory] remote capture dropped a span:", err instanceof Error ? err.message : err)
			})

			if (digest === undefined) {
				let facts: Awaited<ReturnType<RemoteSearcher["initialDigest"]>> | null = null
				try {
					facts = await withTimeout(ensureSearcher().initialDigest(event.prompt, 5), MEMORY_PRE_REQUEST_TIMEOUT_MS)
				} catch (err) {
					console.error("[memory] remote digest unavailable:", err instanceof Error ? err.message : err)
				}
				const section = facts ? remoteDigestSection(facts) : undefined
				if (section) {
					digest = section
					recordDelivered(section.rawTexts)
					setStatus(ctx)
				} else {
					digest = null
				}
			}

			if (digest !== null) {
				void progressive(event.prompt, []).catch(() => undefined)
				return { systemPrompt: `${event.systemPrompt}${digest.text}${remoteNotice()}` }
			}
			return { systemPrompt: `${event.systemPrompt}${remoteNotice()}` }
		})

		pi.on("turn_end", (_event, ctx) => {
			if (!memoryActive()) return
			sessionCwd ??= ctx.cwd
			void ensureCapture()
				.capture(ctx.sessionManager.getEntries())
				.catch(() => undefined)
		})

		pi.on("tool_result", (event, ctx) => {
			if (!memoryActive()) return
			sessionCwd ??= ctx.cwd
			void ensureCapture()
				.capture(ctx.sessionManager.getEntries())
				.catch(() => undefined)
			stepCount += 1
			if (stepCount - lastRecallAtStep < MEMORY_STEP_RECALL_INTERVAL) return
			lastRecallAtStep = stepCount
			const text = event.content
				.filter((block) => block.type === "text")
				.map((block) => (block.type === "text" ? block.text : ""))
				.join("\n")
				.slice(0, 2_000)
			if (text) void progressive(text, []).catch(() => undefined)
		})

		pi.on("session_before_compact", (_event, ctx) => {
			capture?.rebase(ctx.sessionManager.getEntries())
		})

		pi.on("session_shutdown", async (_event, ctx) => {
			if (!memoryActive()) return
			sessionCwd ??= ctx.cwd
			const captureRuntime = ensureCapture()
			try {
				await captureRuntime.capture(ctx.sessionManager.getEntries(), { force: true })
			} catch (err) {
				console.error("[memory] remote capture shutdown failed:", err instanceof Error ? err.message : err)
			}
			await scheduler.settled()
		})

		pi.registerCommand("memory", {
			description: "Manage hosted persistent memory (status, search, enable, disable)",
			handler: async (args, ctx) => {
				const tokens = args?.trim().split(/\s+/).filter(Boolean) ?? []
				const [sub] = tokens
				if (sub === "enable" || sub === "disable") {
					sessionKey = ctx.sessionManager
					setSessionMemoryOverride(sessionKey, sub === "enable")
					digest = undefined
					deliveredKeys.clear()
					deliveredFacts.length = 0
					if (ctx.hasUI) ctx.ui.setStatus(MEMORY_STATUS_KEY, undefined)
					ctx.ui.notify(`Memory ${sub}d for this session.`, "info")
					return
				}
				if (sub === "search" && tokens.length > 1) {
					sessionCwd ??= ctx.cwd
					try {
						const facts = await ensureSearcher().toolSearch(tokens.slice(1).join(" "))
						ctx.ui.notify(remoteToolResult(facts), "info")
					} catch (err) {
						ctx.ui.notify(
							`Remote memory is unreachable — not empty. ${err instanceof Error ? err.message : String(err)}`,
							"error",
						)
					}
					return
				}
				if (sub === "list" || sub === "delete" || sub === "reset" || sub === "edit" || sub === "get") {
					ctx.ui.notify(
						"Remote memory cannot list, edit, delete or reset facts yet — no hosted management API is deployed. Local memory was not read or changed.",
						"warning",
					)
					return
				}
				ctx.ui.notify(overviewText(), "info")
			},
		})

		pi.registerTool(
			createMemorySearchTool({
				search: async (query) => {
					const facts = await ensureSearcher().toolSearch(query)
					return facts.map((fact) => ({
						id: fact.fact.factId,
						memory: fact.displayText ?? fact.fact.text,
						score: fact.score,
					}))
				},
				isEnabled: memoryActive,
				composeResult: (hits) =>
					remoteToolResult(
						hits.map((hit) => ({
							fact: { factId: hit.id ?? "", text: hit.memory ?? "" },
							score: hit.score ?? 0,
						})),
					),
			}),
		)
	}
}

export const REMOTE_MEMORY_NOTICE = `\n\n## Memory\nPersistent memory is enabled and stored in the user's hosted memory. Durable facts from this conversation are captured automatically and sent to the hosted service from this point on; nothing from before enabling it is uploaded. The memory_search tool retrieves facts from previous sessions. The user manages what is stored with the /memory command; hosted list/edit/delete are not available yet, and a restart can drop spans that were not yet accepted.`

export function remoteNotice(): string {
	return REMOTE_MEMORY_NOTICE
}
