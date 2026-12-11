import { describe, expect, it } from "vitest"
import { fromV2Meta, fromV2Method, inboundMeta, outboundMeta, toV2Meta, toV2Method } from "./meta.js"

describe("v2 reverse-DNS _meta", () => {
	it("flattens the kimchi.dev namespace into one dev.kimchi/<field> key per field", () => {
		expect(toV2Meta({ "kimchi.dev": { sourceTimestamp: "t", modelId: "m" }, "com.example/x": 1 })).toEqual({
			"dev.kimchi/sourceTimestamp": "t",
			"dev.kimchi/modelId": "m",
			"com.example/x": 1,
		})
	})

	it("renames kimchi/lifetimeUsage", () => {
		expect(toV2Meta({ "kimchi/lifetimeUsage": { input: 1 } })).toEqual({ "dev.kimchi/lifetimeUsage": { input: 1 } })
	})

	it("leaves reserved W3C keys and foreign namespaces alone", () => {
		const meta = { traceparent: "00-a-b-01", "io.modelcontextprotocol/x": true }
		expect(toV2Meta(meta)).toEqual(meta)
	})

	it("round-trips and accepts the legacy names inbound", () => {
		const v1 = { "kimchi.dev": { backgroundRuns: true, steering: true }, "kimchi/lifetimeUsage": { input: 2 } }
		expect(fromV2Meta(toV2Meta(v1))).toEqual(v1)
		expect(fromV2Meta({ "kimchi.dev": { backgroundRuns: true } })).toEqual({ "kimchi.dev": { backgroundRuns: true } })
		expect(fromV2Meta({ "kimchi.dev": { a: 1 }, "dev.kimchi/b": 2 })).toEqual({ "kimchi.dev": { a: 1, b: 2 } })
	})

	it("rewrites nested _meta objects without mutating the input or touching tool payloads", () => {
		const update = {
			sessionUpdate: "agent_message_chunk",
			_meta: { "kimchi.dev": { sourceTimestamp: "t" } },
			content: [{ type: "text", text: "hi", _meta: { "kimchi.dev": { modelId: "m" } } }],
			rawOutput: { _meta: { "kimchi.dev": { untouched: true } } },
		}
		const out = outboundMeta(update)
		expect(out._meta).toEqual({ "dev.kimchi/sourceTimestamp": "t" })
		expect(out.content[0]?._meta).toEqual({ "dev.kimchi/modelId": "m" })
		expect(out.rawOutput).toBe(update.rawOutput)
		expect(update._meta).toEqual({ "kimchi.dev": { sourceTimestamp: "t" } })
		expect(inboundMeta(out)).toEqual(update)
	})
})

describe("v2 reverse-DNS method names", () => {
	it("maps _kimchi.dev/* to _dev.kimchi/* and back, leaving other names alone", () => {
		expect(toV2Method("_kimchi.dev/compact")).toBe("_dev.kimchi/compact")
		expect(fromV2Method("_dev.kimchi/compact")).toBe("_kimchi.dev/compact")
		expect(fromV2Method("_kimchi.dev/compact")).toBe("_kimchi.dev/compact")
		expect(toV2Method("_com.example/x")).toBe("_com.example/x")
	})
})
