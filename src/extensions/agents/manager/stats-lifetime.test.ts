import { AgentSession, SessionManager } from "@earendil-works/pi-coding-agent"
import { expect, it } from "vitest"

const usage = (input: number, output: number) => ({
	input,
	output,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: input + output,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
})

it("upstream getSessionStats keeps usage from before compaction", () => {
	const sm = SessionManager.inMemory(process.cwd())
	sm.appendMessage({ role: "user", content: "hi", timestamp: 1 } as never)
	const a = sm.appendMessage({
		role: "assistant",
		content: [],
		provider: "p",
		model: "a",
		api: "x",
		usage: usage(9000, 1000),
		stopReason: "stop",
		timestamp: 2,
	} as never)
	sm.appendCompaction("summary", a, 10000, undefined, false, usage(300, 50) as never)
	sm.appendMessage({
		role: "assistant",
		content: [],
		provider: "p",
		model: "b",
		api: "x",
		usage: usage(2000, 100),
		stopReason: "stop",
		timestamp: 3,
	} as never)
	const stats = AgentSession.prototype.getSessionStats.call({
		sessionManager: sm,
		getContextUsage: () => undefined,
	} as never)
	expect(stats.tokens.input).toBe(11_300)
})
