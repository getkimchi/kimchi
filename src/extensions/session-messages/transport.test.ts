import { once } from "node:events"
import { Socket } from "node:net"
import { expect, it, vi } from "vitest"
import { MAX_FRAME_CHARS, readFrames, writeFrame } from "./transport.js"

it("includes the exact JSON character limit and excludes the newline for reads and writes", async () => {
	const value = "é".repeat(MAX_FRAME_CHARS - 2)
	const socket = new Socket()
	const write = vi.spyOn(socket, "write").mockReturnValue(true)
	writeFrame(socket, value)
	const frame = String(write.mock.calls[0][0])
	expect(frame.length).toBe(MAX_FRAME_CHARS + 1)
	expect(() => writeFrame(socket, `${value}x`)).toThrow("over 65536")

	const accept = vi.fn((_frame: unknown) => true)
	readFrames(socket, accept)
	socket.emit("data", frame.slice(0, -1))
	socket.emit("data", `${frame.slice(-1)}${JSON.stringify("next")}\n`)
	expect(accept.mock.calls.map(([item]) => item)).toEqual([value, "next"])

	const error = once(socket, "error")
	socket.emit("data", `${JSON.stringify(`${value}x`)}\n`)
	expect((await error)[0].message).toBe("frame too large")
	expect(accept).toHaveBeenCalledTimes(2)
})
