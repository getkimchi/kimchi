import { describe, expect, expectTypeOf, it } from "vitest"
import { type KimchiDevMeta, kimchiDevMetaOf } from "./capabilities.js"
import type { ModelAttribution } from "./model-attribution.js"
import { composeReplayTimestampMeta, type ReplayTimestampMeta, replayTimestampIso } from "./replay-timestamps.js"

describe("replayTimestampIso", () => {
	it("serializes finite epoch milliseconds, including the epoch", () => {
		expect(replayTimestampIso(0)).toBe("1970-01-01T00:00:00.000Z")
		expect(replayTimestampIso(1_704_067_200_123)).toBe("2024-01-01T00:00:00.123Z")
		expect(replayTimestampIso(-1)).toBe("1969-12-31T23:59:59.999Z")
	})

	it.each([
		["missing", undefined],
		["null", null],
		["string", "1704067200000"],
		["boolean", true],
		["NaN", Number.NaN],
		["positive infinity", Number.POSITIVE_INFINITY],
		["negative infinity", Number.NEGATIVE_INFINITY],
		["above the Date range", 8_640_000_000_000_001],
		["below the Date range", -8_640_000_000_000_001],
	])("omits %s", (_name, value) => {
		expect(replayTimestampIso(value)).toBeUndefined()
	})
})

describe("composeReplayTimestampMeta", () => {
	it("preserves supplied attribution and makes union-only attribution optional", () => {
		const attribution = kimchiDevMetaOf<ModelAttribution>({
			modelId: "anthropic/claude",
			requestedModelId: "anthropic/claude",
		})
		const supplied = composeReplayTimestampMeta(attribution, "sourceTimestamp", 0)
		expectTypeOf(supplied).toEqualTypeOf<KimchiDevMeta<ModelAttribution & ReplayTimestampMeta>>()
		expectTypeOf(supplied["kimchi.dev"].modelId).toEqualTypeOf<string>()

		const missing = composeReplayTimestampMeta(undefined, "resultCreatedAt", 0)
		expectTypeOf(missing).toEqualTypeOf<KimchiDevMeta<ReplayTimestampMeta> | undefined>()
		expectTypeOf(missing?.["kimchi.dev"].resultCreatedAt).toEqualTypeOf<string | undefined>()

		const maybeAttribution: KimchiDevMeta<ModelAttribution> | undefined = Math.random() > 0.5 ? attribution : undefined
		const union = composeReplayTimestampMeta(maybeAttribution, "sourceTimestamp", 0)
		expectTypeOf(union).toEqualTypeOf<KimchiDevMeta<Partial<ModelAttribution> & ReplayTimestampMeta> | undefined>()
		if (union) {
			expectTypeOf(union["kimchi.dev"].modelId).toEqualTypeOf<string | undefined>()
		}
	})

	it("composes source time and model attribution in one vendor object", () => {
		const attribution = kimchiDevMetaOf({
			modelId: "kimchi-dev/glm-5.3",
			requestedModelId: "kimchi-dev/auto",
		})

		expect(composeReplayTimestampMeta(attribution, "sourceTimestamp", 0)).toEqual({
			"kimchi.dev": {
				modelId: "kimchi-dev/glm-5.3",
				requestedModelId: "kimchi-dev/auto",
				sourceTimestamp: "1970-01-01T00:00:00.000Z",
			},
		})
	})

	it("preserves attribution when the historical time is invalid", () => {
		const attribution = kimchiDevMetaOf({ modelId: "anthropic/claude", requestedModelId: "anthropic/claude" })
		expect(composeReplayTimestampMeta(attribution, "sourceTimestamp", Number.NaN)).toBe(attribution)
	})

	it("creates tool-result metadata and leaves empty metadata absent", () => {
		expect(composeReplayTimestampMeta(undefined, "resultCreatedAt", 1_704_067_200_456)).toEqual({
			"kimchi.dev": { resultCreatedAt: "2024-01-01T00:00:00.456Z" },
		})
		expect(composeReplayTimestampMeta(undefined, "sourceTimestamp", undefined)).toBeUndefined()
		expect(composeReplayTimestampMeta(undefined, "resultCreatedAt", "0")).toBeUndefined()
	})
})
