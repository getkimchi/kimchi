import { describe, expect, expectTypeOf, it } from "vitest"
import { type KimchiDevMeta, kimchiDevMetaOf } from "./capabilities.js"
import type { ModelAttribution } from "./model-attribution.js"
import { type SourceTimestampMeta, sourceTimestampIso, sourceTimestampMeta } from "./source-timestamps.js"

describe("sourceTimestampIso", () => {
	it("serializes finite epoch milliseconds, including the epoch", () => {
		expect(sourceTimestampIso(0)).toBe("1970-01-01T00:00:00.000Z")
		expect(sourceTimestampIso(1_704_067_200_123)).toBe("2024-01-01T00:00:00.123Z")
		expect(sourceTimestampIso(-1)).toBe("1969-12-31T23:59:59.999Z")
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
		expect(sourceTimestampIso(value)).toBeUndefined()
	})
})

describe("sourceTimestampMeta", () => {
	it("preserves supplied attribution and makes union-only attribution optional", () => {
		const attribution = kimchiDevMetaOf<ModelAttribution>({
			modelId: "anthropic/claude",
			requestedModelId: "anthropic/claude",
		})
		const supplied = sourceTimestampMeta({ meta: attribution, field: "sourceTimestamp", value: 0 })
		expectTypeOf(supplied).toEqualTypeOf<{ _meta: KimchiDevMeta<ModelAttribution & SourceTimestampMeta> }>()
		expectTypeOf(supplied._meta["kimchi.dev"].modelId).toEqualTypeOf<string>()

		const missing = sourceTimestampMeta({ field: "resultCreatedAt", value: 0 })
		expectTypeOf(missing).toEqualTypeOf<{ _meta?: KimchiDevMeta<SourceTimestampMeta> }>()
		expectTypeOf(missing._meta?.["kimchi.dev"].resultCreatedAt).toEqualTypeOf<string | undefined>()

		const maybeAttribution: KimchiDevMeta<ModelAttribution> | undefined = Math.random() > 0.5 ? attribution : undefined
		const union = sourceTimestampMeta({ meta: maybeAttribution, field: "sourceTimestamp", value: 0 })
		expectTypeOf(union).toEqualTypeOf<{
			_meta?: KimchiDevMeta<Partial<ModelAttribution> & SourceTimestampMeta>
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

		expect(sourceTimestampMeta({ meta: attribution, field: "sourceTimestamp", value: 0 })).toEqual({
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
		const update = sourceTimestampMeta({ meta: attribution, field: "sourceTimestamp", value: Number.NaN })
		expect(update._meta).toBe(attribution)
	})

	it("creates tool-result metadata and leaves empty metadata absent", () => {
		expect(sourceTimestampMeta({ field: "resultCreatedAt", value: 1_704_067_200_456 })).toEqual({
			_meta: { "kimchi.dev": { resultCreatedAt: "2024-01-01T00:00:00.456Z" } },
		})
		expect(sourceTimestampMeta({ field: "sourceTimestamp", value: undefined })).toEqual({})
		expect(sourceTimestampMeta({ field: "resultCreatedAt", value: "0" })).toEqual({})
	})
})
