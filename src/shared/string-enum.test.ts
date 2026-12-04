import type { ToolCall } from "@earendil-works/pi-ai"
import { validateToolArguments } from "@earendil-works/pi-ai"
import { Type } from "typebox"
import { describe, expect, it } from "vitest"
import { StringEnum } from "./string-enum.js"

describe("StringEnum", () => {
	it("emits a provider-safe plain enum schema", () => {
		expect(StringEnum(["a", "b"] as const, { description: "d", default: "a" })).toMatchObject({
			type: "string",
			enum: ["a", "b"],
			description: "d",
			default: "a",
		})
	})

	it("validates through pi-ai's tool argument validation", () => {
		const tool = {
			name: "t",
			description: "",
			parameters: Type.Object({ mode: StringEnum(["fast", "deep"] as const) }),
		}
		const call = (mode: string) => ({ type: "toolCall", id: "1", name: "t", arguments: { mode } }) as ToolCall
		expect(validateToolArguments(tool, call("deep"))).toEqual({ mode: "deep" })
		expect(() => validateToolArguments(tool, call("slow"))).toThrow(/Validation failed/)
	})
})
