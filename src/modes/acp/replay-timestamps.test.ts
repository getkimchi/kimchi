import { describe, expect, expectTypeOf, it } from "vitest"
import { type KimchiDevMeta, kimchiDevMetaOf } from "./capabilities.js"
import type { ModelAttribution } from "./model-attribution.js"
import { type ReplayTimestampMeta, replayTimestampIso, replayTimestampMeta } from "./replay-timestamps.js"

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

describe("replayTimestampMeta", () => {
	it("preserves supplied attribution and makes union-only attribution optional", () => {
		const attribution = kimchiDevMetaOf<ModelAttribution>({
			modelId: "anthropic/claude",
			requestedModelId: "anthropic/claude",
		})
		const supplied = replayTimestampMeta({ meta: attribution, field: "sourceTimestamp", value: 0 })
		expectTypeOf(supplied).toEqualTypeOf<{ _meta: KimchiDevMeta<ModelAttribution & ReplayTimestampMeta> }>()
		expectTypeOf(supplied._meta["kimchi.dev"].modelId).toEqualTypeOf<string>()

		const missing = replayTimestampMeta({ field: "resultCreatedAt", value: 0 })
		expectTypeOf(missing).toEqualTypeOf<{ _meta?: KimchiDevMeta<ReplayTimestampMeta> }>()
		expectTypeOf(missing._meta?.["kimchi.dev"].resultCreatedAt).toEqualTypeOf<string | undefined>()

		const maybeAttribution: KimchiDevMeta<ModelAttribution> | undefined = Math.random() > 0.5 ? attribution : undefined
		const union = replayTimestampMeta({ meta: maybeAttribution, field: "sourceTimestamp", value: 0 })
		expectTypeOf(union).toEqualTypeOf<{
			_meta?: KimchiDevMeta<Partial<ModelAttribution> & ReplayTimestampMeta>
		}>()
		if (union._meta) {
			expectTypeOf(union._meta["kimchi.dev"].modelId).toEqualTypeOf<string | undefined>()
		}
	})

	it("composes source time and model attribution in one vendor object", () => {
		const attribution = kimchiDevMetaOf({
			modelId: "kimchi-dev/glm-5.3",
			requestedModelId: "kimchi-dev/auto",
		})

		expect(replayTimestampMeta({ meta: attribution, field: "sourceTimestamp", value: 0 })).toEqual({
			_meta: {
				"kimchi.dev": {
					modelId: "kimchi-dev/glm-5.3",
					requestedModelId: "kimchi-dev/auto",
					sourceTimestamp: "1970-01-01T00:00:00.000Z",
				},
			},
		})
	})

	it("preserves attribution when the historical time is invalid", () => {
		const attribution = kimchiDevMetaOf({ modelId: "anthropic/claude", requestedModelId: "anthropic/claude" })
		const update = replayTimestampMeta({ meta: attribution, field: "sourceTimestamp", value: Number.NaN })
		expect(update._meta).toBe(attribution)
	})

	it("creates tool-result metadata and leaves empty metadata absent", () => {
		expect(replayTimestampMeta({ field: "resultCreatedAt", value: 1_704_067_200_456 })).toEqual({
			_meta: { "kimchi.dev": { resultCreatedAt: "2024-01-01T00:00:00.456Z" } },
		})
		expect(replayTimestampMeta({ field: "sourceTimestamp", value: undefined })).toEqual({})
		expect(replayTimestampMeta({ field: "resultCreatedAt", value: "0" })).toEqual({})
	})
})
