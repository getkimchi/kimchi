import type { MessageEndEvent, SessionEntry } from "@earendil-works/pi-coding-agent"
import { afterEach, describe, expect, it, vi } from "vitest"
import * as config from "../../config.js"
import { createContext } from "../__mocks__/context.js"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import { type AssistantMessage, createAssistantEntry } from "../__mocks__/session-entries.js"
import { countHanLetters } from "./check.js"
import {
	LANGUAGE_DRIFT_CHECK_DISABLE_FLAG,
	LANGUAGE_DRIFT_ENTRY_TYPE,
	LANGUAGE_DRIFT_EVENTS,
	type LanguageDriftDetectedPayload,
	type LanguageDriftEntry,
} from "./events.js"
import languageDriftExtension from "./index.js"

const ENGLISH_REQUEST = "Please review this function and explain how it handles configuration errors."
const CHINESE_SAMPLE = "这个函数先读取配置文件，再检查每个字段，最后返回已经验证的运行参数。"
const KOREAN_SAMPLE = "이 함수는 설정 파일을 읽고 각 항목을 확인한 다음 검증된 실행 설정을 반환합니다."

type MessageSessionEntry = Extract<SessionEntry, { type: "message" }>
type AgentMessage = MessageSessionEntry["message"]
type UserMessage = Extract<AgentMessage, { role: "user" }>
type ToolResultMessage = Extract<AgentMessage, { role: "toolResult" }>

function messageEntry(message: AgentMessage, id: string): MessageSessionEntry {
	return { type: "message", id, parentId: null, timestamp: "1", message }
}

function userMessage(text: string): UserMessage {
	return { role: "user", content: text, timestamp: 1 }
}

function userEntry(text: string, id = "user-1"): MessageSessionEntry {
	return messageEntry(userMessage(text), id)
}

function toolResultMessage(text: string): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: "call-1",
		toolName: "read",
		content: [{ type: "text", text }],
		details: {},
		isError: false,
		timestamp: 1,
	}
}

function toolResultEntry(text = "ok"): MessageSessionEntry {
	return messageEntry(toolResultMessage(text), "tool-result-1")
}

function bashExecutionEntry(text: string, excludeFromContext = false): MessageSessionEntry {
	return messageEntry(
		{
			role: "bashExecution",
			command: "sample-command",
			output: text,
			exitCode: 0,
			cancelled: false,
			truncated: false,
			excludeFromContext,
			timestamp: 1,
		},
		"bash-execution-1",
	)
}

function customEntry(text: string): MessageSessionEntry {
	return messageEntry(
		{
			role: "custom",
			customType: "sample-source",
			content: [{ type: "text", text }],
			display: false,
			timestamp: 1,
		},
		"custom-message-1",
	)
}

function summaryMessageEntries(text: string): MessageSessionEntry[] {
	return [
		messageEntry({ role: "compactionSummary", summary: text, tokensBefore: 100, timestamp: 1 }, "compaction-summary-1"),
		messageEntry({ role: "branchSummary", summary: text, fromId: null, timestamp: 1 }, "branch-summary-message-1"),
	]
}

function customMessageEntry(text: string): SessionEntry {
	return {
		type: "custom_message",
		id: "custom-message-entry-1",
		parentId: null,
		timestamp: "1",
		customType: "sample-source",
		content: [{ type: "text", text }],
		display: false,
	}
}

function summaryEntries(text: string): SessionEntry[] {
	return [
		{
			type: "compaction",
			id: "compaction-1",
			parentId: null,
			timestamp: "1",
			summary: text,
			firstKeptEntryId: "kept-1",
			tokensBefore: 100,
		},
		{
			type: "branch_summary",
			id: "branch-summary-1",
			parentId: null,
			timestamp: "1",
			fromId: "source-1",
			summary: text,
		},
	]
}

function customDriftEntry(outcome: "drift" | "unsure"): SessionEntry {
	return {
		type: "custom",
		id: "drift-1",
		parentId: null,
		timestamp: "1",
		customType: LANGUAGE_DRIFT_ENTRY_TYPE,
		data: { schemaVersion: 1, outcome },
	}
}

function messageEnd(message: AgentMessage): MessageEndEvent {
	return { type: "message_end", message }
}

function assistantMessageEnd(content: AssistantMessage["content"]): MessageEndEvent {
	return messageEnd(createAssistantEntry(content).message)
}

function driftMessageEnd(): MessageEndEvent {
	return assistantMessageEnd([{ type: "text", text: CHINESE_SAMPLE }])
}

function quotedPassageMessageEnd(): MessageEndEvent {
	return assistantMessageEnd([{ type: "text", text: `Source passage follows:\n\n${CHINESE_SAMPLE}` }])
}

function createHarness(branch: SessionEntry[]) {
	const harness = createExtensionApi()
	languageDriftExtension(harness.api)
	const ctx = createContext({ sessionManager: { getBranch: () => branch } })
	return {
		...harness,
		ctx,
		onMessageEnd: harness.getHandler<MessageEndEvent>("message_end"),
		onBeforeAgentStart: harness.getHandler<Record<string, never>>("before_agent_start"),
	}
}

function expectNothingRecorded(harness: ReturnType<typeof createHarness>): void {
	expect(harness.appendEntry).not.toHaveBeenCalled()
	expect(harness.emitEvent).not.toHaveBeenCalled()
}

afterEach(() => {
	vi.restoreAllMocks()
})

describe("languageDriftExtension", () => {
	it("records a drift with the new entry and payload shapes", async () => {
		const harness = createHarness([userEntry(ENGLISH_REQUEST)])

		const result = await harness.onMessageEnd(driftMessageEnd(), harness.ctx)

		expect(result).toBeUndefined()
		expect(harness.appendEntry).toHaveBeenCalledOnce()
		expect(harness.appendEntry).toHaveBeenCalledWith(LANGUAGE_DRIFT_ENTRY_TYPE, {
			schemaVersion: 1,
			outcome: "drift",
			hanLetters: countHanLetters(CHINESE_SAMPLE),
			userScript: "latin",
			pinned: false,
			afterToolResult: false,
			thinkingLevel: "off",
		} satisfies LanguageDriftEntry)
		expect(harness.emitEvent).toHaveBeenCalledOnce()
		expect(harness.emitEvent).toHaveBeenCalledWith(LANGUAGE_DRIFT_EVENTS.DETECTED, {
			outcome: "drift",
			han_letters: countHanLetters(CHINESE_SAMPLE),
			user_script: "latin",
			pinned: false,
			after_tool_result: false,
			thinking_level: "off",
			is_subagent: false,
			interactive: true,
		})
	})

	it("records an unsure result as unsure", async () => {
		const harness = createHarness([userEntry("write the summary we send to Chinese customers next week")])

		await harness.onMessageEnd(driftMessageEnd(), harness.ctx)

		const [entry] = harness.getAppendedEntries<LanguageDriftEntry>(LANGUAGE_DRIFT_ENTRY_TYPE)
		expect(entry.outcome).toBe("unsure")
		expect(harness.emitEvent).toHaveBeenCalledWith(
			LANGUAGE_DRIFT_EVENTS.DETECTED,
			expect.objectContaining({ outcome: "unsure" }),
		)
	})

	it("does nothing for a clean reply", async () => {
		const harness = createHarness([userEntry("이 함수를 검토해 주세요")])

		await harness.onMessageEnd(assistantMessageEnd([{ type: "text", text: KOREAN_SAMPLE }]), harness.ctx)

		expectNothingRecorded(harness)
	})

	it("does not read the session branch below twenty Han letters", async () => {
		const getBranch = vi.fn(() => [userEntry(ENGLISH_REQUEST)])
		const harness = createExtensionApi()
		languageDriftExtension(harness.api)
		const ctx = createContext({ sessionManager: { getBranch } })
		const onMessageEnd = harness.getHandler<MessageEndEvent>("message_end")

		await onMessageEnd(assistantMessageEnd([{ type: "text", text: "短".repeat(19) }]), ctx)

		expect(getBranch).not.toHaveBeenCalled()
		expect(harness.appendEntry).not.toHaveBeenCalled()
		expect(harness.emitEvent).not.toHaveBeenCalled()
	})

	it("does not read the session branch for a plain English reply", async () => {
		const getBranch = vi.fn(() => [userEntry(ENGLISH_REQUEST)])
		const harness = createExtensionApi()
		languageDriftExtension(harness.api)
		const ctx = createContext({ sessionManager: { getBranch } })
		const onMessageEnd = harness.getHandler<MessageEndEvent>("message_end")

		await onMessageEnd(assistantMessageEnd([{ type: "text", text: "All good, nothing else changed." }]), ctx)

		expect(getBranch).not.toHaveBeenCalled()
		expect(harness.appendEntry).not.toHaveBeenCalled()
		expect(harness.emitEvent).not.toHaveBeenCalled()
	})

	it("marks a drift that follows a tool result", async () => {
		const harness = createHarness([
			userEntry(ENGLISH_REQUEST),
			createAssistantEntry([{ type: "toolCall", id: "call-1", name: "read", arguments: {} }], {
				id: "assistant-1",
			}),
			toolResultEntry(),
		])

		await harness.onMessageEnd(driftMessageEnd(), harness.ctx)

		const [entry] = harness.getAppendedEntries<LanguageDriftEntry>(LANGUAGE_DRIFT_ENTRY_TYPE)
		expect(entry.afterToolResult).toBe(true)
		expect(harness.emitEvent).toHaveBeenCalledWith(
			LANGUAGE_DRIFT_EVENTS.DETECTED,
			expect.objectContaining({ after_tool_result: true }),
		)
	})

	it("ignores Chinese repeated verbatim from a tool result", async () => {
		const harness = createHarness([
			userEntry("read book.txt and analyse the style"),
			createAssistantEntry([{ type: "toolCall", id: "call-1", name: "read", arguments: {} }], {
				id: "assistant-1",
			}),
			toolResultEntry(CHINESE_SAMPLE),
		])

		await harness.onMessageEnd(driftMessageEnd(), harness.ctx)

		expectNothingRecorded(harness)
	})

	it("ignores Chinese repeated verbatim from bash execution output", async () => {
		const harness = createHarness([userEntry(ENGLISH_REQUEST), bashExecutionEntry(CHINESE_SAMPLE)])

		await harness.onMessageEnd(quotedPassageMessageEnd(), harness.ctx)

		expectNothingRecorded(harness)
	})

	it("ignores Chinese repeated verbatim from an extension-injected custom message", async () => {
		const harness = createHarness([userEntry(ENGLISH_REQUEST), customEntry(CHINESE_SAMPLE)])

		await harness.onMessageEnd(quotedPassageMessageEnd(), harness.ctx)

		expectNothingRecorded(harness)
	})

	it("ignores Chinese repeated verbatim from compaction and branch summary messages", async () => {
		const harness = createHarness([userEntry(ENGLISH_REQUEST), ...summaryMessageEntries(CHINESE_SAMPLE)])

		await harness.onMessageEnd(quotedPassageMessageEnd(), harness.ctx)

		expectNothingRecorded(harness)
	})

	it("ignores Chinese repeated verbatim from a persisted custom message", async () => {
		const harness = createHarness([userEntry(ENGLISH_REQUEST), customMessageEntry(CHINESE_SAMPLE)])

		await harness.onMessageEnd(quotedPassageMessageEnd(), harness.ctx)

		expectNothingRecorded(harness)
	})

	it("ignores Chinese repeated verbatim from compaction and branch summary entries", async () => {
		const harness = createHarness([userEntry(ENGLISH_REQUEST), ...summaryEntries(CHINESE_SAMPLE)])

		await harness.onMessageEnd(quotedPassageMessageEnd(), harness.ctx)

		expectNothingRecorded(harness)
	})

	it("does not exempt Chinese from bash output excluded from context", async () => {
		const harness = createHarness([userEntry(ENGLISH_REQUEST), bashExecutionEntry(CHINESE_SAMPLE, true)])

		await harness.onMessageEnd(quotedPassageMessageEnd(), harness.ctx)

		const [entry] = harness.getAppendedEntries<LanguageDriftEntry>(LANGUAGE_DRIFT_ENTRY_TYPE)
		expect(entry.outcome).toBe("drift")
		expect(harness.emitEvent).toHaveBeenCalledOnce()
	})

	it("freezes the request window at the first earlier drift entry", async () => {
		const harness = createHarness([
			userEntry(ENGLISH_REQUEST),
			customDriftEntry("drift"),
			userEntry("why are you answering in Chinese?", "user-2"),
		])

		await harness.onMessageEnd(driftMessageEnd(), harness.ctx)

		const [entry] = harness.getAppendedEntries<LanguageDriftEntry>(LANGUAGE_DRIFT_ENTRY_TYPE)
		expect(entry.outcome).toBe("drift")
	})

	it("ignores thinking and tool-call blocks", async () => {
		const harness = createHarness([userEntry(ENGLISH_REQUEST)])

		await harness.onMessageEnd(
			assistantMessageEnd([
				{ type: "thinking", thinking: CHINESE_SAMPLE },
				{ type: "text", text: "Review complete." },
			]),
			harness.ctx,
		)

		expectNothingRecorded(harness)
	})

	it("ignores non-assistant messages", async () => {
		const harness = createHarness([userEntry(ENGLISH_REQUEST)])

		await harness.onMessageEnd(messageEnd(toolResultMessage(CHINESE_SAMPLE)), harness.ctx)

		expectNothingRecorded(harness)
	})

	it("uses the pinned language read at run start", async () => {
		const loadConfig = vi
			.spyOn(config, "loadConfig")
			.mockReturnValue({ apiKey: "", language: "中文" } as ReturnType<typeof config.loadConfig>)
		const chinese = createHarness([userEntry(ENGLISH_REQUEST)])
		await chinese.onBeforeAgentStart({}, chinese.ctx)

		await chinese.onMessageEnd(driftMessageEnd(), chinese.ctx)

		expectNothingRecorded(chinese)
		expect(loadConfig).toHaveBeenCalledWith({ cwd: chinese.ctx.cwd })

		loadConfig.mockReturnValue({ apiKey: "", language: "English" } as ReturnType<typeof config.loadConfig>)
		const english = createHarness([userEntry(ENGLISH_REQUEST)])
		await english.onBeforeAgentStart({}, english.ctx)
		await english.onMessageEnd(driftMessageEnd(), english.ctx)

		const [entry] = english.getAppendedEntries<LanguageDriftEntry>(LANGUAGE_DRIFT_ENTRY_TYPE)
		expect(entry.pinned).toBe(true)
	})

	it("sets routed_model when responseModel differs from model", async () => {
		const harness = createHarness([userEntry(ENGLISH_REQUEST)])
		const event = driftMessageEnd()
		if (event.message.role !== "assistant") throw new Error("assistant fixture required")
		event.message.model = "auto"
		event.message.responseModel = "provider/routed-v1"

		await harness.onMessageEnd(event, harness.ctx)

		const payload = harness.emitEvent.mock.calls[0]?.[1] as LanguageDriftDetectedPayload
		expect(payload.routed_model).toBe("provider/routed-v1")
	})

	it("omits routed_model when responseModel equals model", async () => {
		const harness = createHarness([userEntry(ENGLISH_REQUEST)])
		const event = driftMessageEnd()
		if (event.message.role !== "assistant") throw new Error("assistant fixture required")
		event.message.responseModel = event.message.model

		await harness.onMessageEnd(event, harness.ctx)

		const payload = harness.emitEvent.mock.calls[0]?.[1] as LanguageDriftDetectedPayload
		expect("routed_model" in payload).toBe(false)
	})

	it("the kill switch turns the check off", async () => {
		const previous = process.env[LANGUAGE_DRIFT_CHECK_DISABLE_FLAG]
		process.env[LANGUAGE_DRIFT_CHECK_DISABLE_FLAG] = "1"
		try {
			const harness = createHarness([userEntry(ENGLISH_REQUEST)])

			await harness.onMessageEnd(driftMessageEnd(), harness.ctx)

			expectNothingRecorded(harness)
		} finally {
			if (previous === undefined) Reflect.deleteProperty(process.env, LANGUAGE_DRIFT_CHECK_DISABLE_FLAG)
			else process.env[LANGUAGE_DRIFT_CHECK_DISABLE_FLAG] = previous
		}
	})

	it("never throws", () => {
		const { api, getHandler, appendEntry, emitEvent } = createExtensionApi()
		languageDriftExtension(api)
		const onMessageEnd = getHandler<MessageEndEvent>("message_end")
		const ctx = createContext({
			sessionManager: {
				getBranch: () => {
					throw new Error("branch unavailable")
				},
			},
		})

		expect(onMessageEnd(driftMessageEnd(), ctx)).toBeUndefined()
		expect(appendEntry).not.toHaveBeenCalled()
		expect(emitEvent).not.toHaveBeenCalled()
	})

	it("the payload and entry carry no text", async () => {
		const harness = createHarness([userEntry(ENGLISH_REQUEST)])

		await harness.onMessageEnd(driftMessageEnd(), harness.ctx)

		const entries = harness.getAppendedEntries(LANGUAGE_DRIFT_ENTRY_TYPE)
		const eventPayload = harness.emitEvent.mock.calls[0]?.[1]
		for (const serialized of [JSON.stringify(entries), JSON.stringify(eventPayload)]) {
			expect(serialized).not.toContain("配置文件")
			expect(serialized).not.toContain("review this function")
		}
	})
})
