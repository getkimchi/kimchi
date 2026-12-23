import {
	type CustomMessageEntry,
	type ExtensionAPI,
	type SessionEntry,
	sessionEntryToContextMessages,
} from "@earendil-works/pi-coding-agent"
import { loadConfig } from "../../config.js"
import { isEvictedContent, KIMCHI_LOG_MARKER_PREFIX } from "../../shared/history/history-content.js"
import { isAgentWorker } from "../agent-worker-context.js"
import { checkReplyLanguage, countHanLetters, HAN_RUN, isChinesePin, MIN_HAN_LETTERS } from "./check.js"
import {
	emitLanguageDriftDetected,
	LANGUAGE_DRIFT_CHECK_DISABLE_FLAG,
	LANGUAGE_DRIFT_ENTRY_TYPE,
	LANGUAGE_DRIFT_SCHEMA_VERSION,
	type LanguageDriftEntry,
} from "./events.js"

function contentText(content: CustomMessageEntry["content"]): string {
	if (typeof content === "string") return content
	return content
		.filter((block) => block.type === "text")
		.map((block) => block.text)
		.join("\n")
}

type MessageSessionEntry = Extract<SessionEntry, { type: "message" }>
type AgentMessage = MessageSessionEntry["message"]

interface EntryDigest {
	userText?: string
	hanRuns: readonly string[]
}

function readMessageText(message: AgentMessage): string | undefined {
	switch (message.role) {
		case "user":
		case "toolResult":
		case "custom":
			return contentText(message.content)
		case "bashExecution":
			return message.excludeFromContext === true ? undefined : message.output
		case "compactionSummary":
		case "branchSummary":
			return message.summary
		default:
			return undefined
	}
}

function readText(entry: SessionEntry): string | undefined {
	if (entry.type === "message") return readMessageText(entry.message)
	if (entry.type === "custom_message") return contentText(entry.content)
	if (entry.type === "compaction" || entry.type === "branch_summary") return entry.summary
	return undefined
}

function hasEvictedReadText(entry: SessionEntry): boolean {
	if (entry.type === "custom_message") return isEvictedContent(entry.content)
	if (entry.type !== "message") return false
	switch (entry.message.role) {
		case "user":
		case "toolResult":
		case "custom":
			return isEvictedContent(entry.message.content)
		default:
			return false
	}
}

function digestEntry(entry: SessionEntry): EntryDigest {
	let text = readText(entry)
	if (hasEvictedReadText(entry)) {
		text = sessionEntryToContextMessages(entry)
			.map(readMessageText)
			.filter((messageText): messageText is string => messageText !== undefined)
			.join("\n")
		// An unresolved marker is neither something the user typed nor text the model read.
		if (text.startsWith(KIMCHI_LOG_MARKER_PREFIX)) text = ""
	}
	const isUserMessage = entry.type === "message" && entry.message.role === "user"
	return {
		userText: isUserMessage ? (text ?? "") : undefined,
		hanRuns: text === undefined ? [] : [...new Set((text.match(HAN_RUN) ?? []).filter((run) => run.length >= 2))],
	}
}

function entryDigest(entry: SessionEntry, digests: Map<string, EntryDigest>): EntryDigest {
	const cached = digests.get(entry.id)
	if (cached !== undefined) return cached
	const digest = digestEntry(entry)
	digests.set(entry.id, digest)
	return digest
}

export default function languageDriftExtension(pi: ExtensionAPI): void {
	let pinnedLanguage: string | undefined
	const digests = new Map<string, EntryDigest>()

	pi.on("session_start", () => {
		digests.clear()
	})

	pi.on("before_agent_start", (_event, ctx) => {
		pinnedLanguage = loadConfig({ cwd: ctx.cwd }).language
	})

	pi.on("message_end", (event, ctx) => {
		try {
			if (process.env[LANGUAGE_DRIFT_CHECK_DISABLE_FLAG] === "1") return
			if (isAgentWorker()) return

			const message = event.message
			if (message.role !== "assistant") return
			if (message.stopReason === "aborted" || message.stopReason === "error") return
			const reply = message.content
				.filter((block) => block.type === "text")
				.map((block) => block.text)
				.join("\n")
			if (!reply.trim()) return
			if (countHanLetters(reply) < MIN_HAN_LETTERS) return
			if (pinnedLanguage !== undefined && isChinesePin(pinnedLanguage)) return

			const branch = ctx.sessionManager.getBranch()
			const userTexts: string[] = []
			const readHanRuns = new Set<string>()
			let firstDriftUserCount: number | undefined
			for (const entry of branch) {
				const digest = entryDigest(entry, digests)
				if (digest.userText !== undefined) userTexts.push(digest.userText)
				for (const run of digest.hanRuns) readHanRuns.add(run)
				if (
					firstDriftUserCount === undefined &&
					entry.type === "custom" &&
					entry.customType === LANGUAGE_DRIFT_ENTRY_TYPE
				) {
					const data: unknown = entry.data
					if (
						data !== null &&
						typeof data === "object" &&
						"outcome" in data &&
						(data as { outcome?: unknown }).outcome === "drift"
					) {
						firstDriftUserCount = userTexts.length
					}
				}
			}

			const result = checkReplyLanguage({
				userTexts,
				// A reply run can only match inside a source run, so these runs answer the same queries as full text.
				readText: [...readHanRuns].join("\n"),
				reply,
				pinnedLanguage,
				firstDriftUserCount,
			})
			if (result.outcome === "ok") return

			const lastNonAssistantEntry = branch.findLast(
				(entry) => entry.type === "message" && entry.message.role !== "assistant",
			)
			const afterToolResult =
				lastNonAssistantEntry?.type === "message" && lastNonAssistantEntry.message.role === "toolResult"
			const thinkingLevel = pi.getThinkingLevel()
			const routedModel =
				typeof message.responseModel === "string" && message.responseModel !== message.model
					? message.responseModel
					: undefined
			const entry: LanguageDriftEntry = {
				schemaVersion: LANGUAGE_DRIFT_SCHEMA_VERSION,
				outcome: result.outcome,
				hanLetters: result.hanLetters,
				userScript: result.userScript,
				pinned: pinnedLanguage !== undefined,
				afterToolResult,
				thinkingLevel,
				...(routedModel !== undefined ? { routedModel } : {}),
			}
			pi.appendEntry(LANGUAGE_DRIFT_ENTRY_TYPE, entry)
			emitLanguageDriftDetected(pi, {
				outcome: result.outcome,
				han_letters: result.hanLetters,
				user_script: result.userScript,
				pinned: pinnedLanguage !== undefined,
				after_tool_result: afterToolResult,
				thinking_level: thinkingLevel,
				...(routedModel !== undefined ? { routed_model: routedModel } : {}),
				is_subagent: isAgentWorker(),
				interactive: ctx.hasUI,
			})
		} catch {
			// observe-only: never break a turn
		}
	})
}
