import type { CustomMessageEntry, ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent"
import { loadConfig } from "../../config.js"
import { isAgentWorker } from "../agent-worker-context.js"
import { checkReplyLanguage, countHanLetters, MIN_HAN_LETTERS } from "./check.js"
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

function readText(entry: SessionEntry): string | undefined {
	if (entry.type === "message") {
		switch (entry.message.role) {
			case "user":
			case "toolResult":
			case "custom":
				return contentText(entry.message.content)
			case "bashExecution":
				return entry.message.excludeFromContext === true ? undefined : entry.message.output
			case "compactionSummary":
			case "branchSummary":
				return entry.message.summary
			default:
				return undefined
		}
	}
	if (entry.type === "custom_message") return contentText(entry.content)
	if (entry.type === "compaction" || entry.type === "branch_summary") return entry.summary
	return undefined
}

export default function languageDriftExtension(pi: ExtensionAPI): void {
	let pinnedLanguage: string | undefined

	pi.on("before_agent_start", (_event, ctx) => {
		pinnedLanguage = loadConfig({ cwd: ctx.cwd }).language
	})

	pi.on("message_end", (event, ctx) => {
		try {
			if (process.env[LANGUAGE_DRIFT_CHECK_DISABLE_FLAG] === "1") return
			if (isAgentWorker()) return

			const message = event.message
			if (message.role !== "assistant") return
			const reply = message.content
				.filter((block) => block.type === "text")
				.map((block) => block.text)
				.join("\n")
			if (!reply.trim()) return
			if (countHanLetters(reply) < MIN_HAN_LETTERS) return

			const branch = ctx.sessionManager.getBranch()
			const userTexts: string[] = []
			const readTexts: string[] = []
			let firstDriftUserCount: number | undefined
			for (const entry of branch) {
				if (entry.type === "message" && entry.message.role === "user") {
					userTexts.push(contentText(entry.message.content))
				}
				const text = readText(entry)
				if (text !== undefined && /\p{Script=Han}/u.test(text)) readTexts.push(text)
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
				readText: readTexts.join("\n"),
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
