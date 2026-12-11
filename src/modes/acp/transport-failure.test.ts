import type { Stream } from "@agentclientprotocol/sdk/unstable"
import { describe, expect, it } from "vitest"
import { trackTransportFailure } from "./transport-failure.js"

type Message = Stream["readable"] extends ReadableStream<infer M> ? M : never

const message = { jsonrpc: "2.0", method: "ping" } as Message

function streamFrom(readable: ReadableStream<Message>, writable: WritableStream<Message>): Stream {
	return { readable, writable }
}

describe("trackTransportFailure", () => {
	it("stays clean when the input ends and the output closes normally", async () => {
		const written: Message[] = []
		const tracked = trackTransportFailure(
			streamFrom(
				new ReadableStream({
					start(controller) {
						controller.enqueue(message)
						controller.close()
					},
				}),
				new WritableStream({ write: (m) => void written.push(m) }),
			),
		)
		const reader = tracked.stream.readable.getReader()
		expect((await reader.read()).value).toEqual(message)
		expect((await reader.read()).done).toBe(true)
		const writer = tracked.stream.writable.getWriter()
		await writer.write(message)
		await writer.close()
		expect(written).toEqual([message])
		expect(tracked.failed()).toBe(false)
	})

	it("reports a failed read", async () => {
		const tracked = trackTransportFailure(
			streamFrom(
				new ReadableStream({
					pull(controller) {
						controller.error(new Error("bad frame"))
					},
				}),
				new WritableStream(),
			),
		)
		await expect(tracked.stream.readable.getReader().read()).rejects.toThrow("bad frame")
		expect(tracked.failed()).toBe(true)
	})

	it("reports a failed write", async () => {
		const tracked = trackTransportFailure(
			streamFrom(
				new ReadableStream(),
				new WritableStream({
					write() {
						throw new Error("EPIPE")
					},
				}),
			),
		)
		await expect(tracked.stream.writable.getWriter().write(message)).rejects.toThrow("EPIPE")
		expect(tracked.failed()).toBe(true)
	})
})
