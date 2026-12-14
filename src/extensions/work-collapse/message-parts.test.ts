import { Markdown, MouseRegion, Spacer, Text } from "@earendil-works/pi-tui"
import { describe, expect, it } from "vitest"
import { messagePartKind, tagMessagePart, tagThinkingPart, thinkingPartInfo } from "./message-parts.js"

describe("message parts", () => {
	it("returns the tag of a tagged child", () => {
		const child = new Text("x", 0, 0)
		expect(tagMessagePart(child, "status")).toBe(child)
		expect(messagePartKind(child)).toBe("status")
	})

	it("a tag wins over the fallback classifier", () => {
		expect(messagePartKind(tagMessagePart(new Spacer(1), "thinking"))).toBe("thinking")
	})

	it("classifies an untagged Spacer as a spacer", () => {
		expect(messagePartKind(new Spacer(1))).toBe("spacer")
	})

	it("classifies an untagged MouseRegion as thinking", () => {
		expect(messagePartKind(new MouseRegion(new Text("t", 0, 0), () => undefined))).toBe("thinking")
	})

	it("classifies anything else untagged as text, so it stays visible", () => {
		expect(messagePartKind(new Text("x", 0, 0))).toBe("text")
		expect(messagePartKind(new Markdown("x", 0, 0, {} as never))).toBe("text")
		expect(messagePartKind({})).toBe("text")
	})

	it("tagThinkingPart stores info and kind thinking", () => {
		const child = new Text("Thought for 3s", 0, 0)
		const info = { collapsed: true, label: true, startedAt: 1_000, endedAt: 4_000 }
		expect(tagThinkingPart(child, info)).toBe(child)
		expect(messagePartKind(child)).toBe("thinking")
		expect(thinkingPartInfo(child)).toEqual(info)
	})

	it("untagged parts and plain thinking tags have no thinking info", () => {
		expect(thinkingPartInfo(new Text("x", 0, 0))).toBeUndefined()
		expect(thinkingPartInfo(tagMessagePart(new Text("x", 0, 0), "thinking"))).toBeUndefined()
	})
})
