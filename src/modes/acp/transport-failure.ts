// Records whether an ACP transport ended by failing rather than closing.
//
// The SDK protocol router's `closed` always resolves, also when the transport
// dies (a json-stream failure, the pipe killed mid-turn). runAcpMode still
// owes the launcher a failing exit code in that case, so it wraps the stream
// and reads the verdict after `closed` resolves.

import type { Stream } from "@agentclientprotocol/sdk/unstable"

type Message = Stream["readable"] extends ReadableStream<infer M> ? M : never

export interface TrackedTransport {
	stream: Stream
	/** True once a read or write failed, or the output was aborted. */
	failed(): boolean
}

export function trackTransportFailure(stream: Stream): TrackedTransport {
	let failed = false
	const reader = stream.readable.getReader()
	const readable = new ReadableStream<Message>({
		async pull(controller) {
			try {
				const next = await reader.read()
				if (next.done) controller.close()
				else controller.enqueue(next.value)
			} catch (error) {
				failed = true
				controller.error(error)
			}
		},
		cancel: (reason) => reader.cancel(reason),
	})
	const writer = stream.writable.getWriter()
	const writable = new WritableStream<Message>({
		async write(message) {
			try {
				await writer.write(message)
			} catch (error) {
				failed = true
				throw error
			}
		},
		close: () => writer.close(),
		abort: (reason) => {
			failed = true
			return writer.abort(reason)
		},
	})
	return { stream: { readable, writable }, failed: () => failed }
}
