import { expect, it } from "vitest"
import { RPC_ERRORS, readRpcRequest, readSendRequest, readTask, readTaskId } from "./wire.js"

const message = (fields: Record<string, unknown> = {}) => ({
	message: { messageId: "m1", role: "ROLE_USER", parts: [{ text: "Run the tests." }], ...fields },
})

it("takes JSON-RPC 2.0 requests with a method and an id, and nothing else", () => {
	expect(readRpcRequest({ jsonrpc: "2.0", id: 7, method: "GetTask", params: { id: "t" } })).toEqual({
		id: 7,
		method: "GetTask",
		params: { id: "t" },
	})
	for (const bad of [[], { jsonrpc: "1.0", id: 1, method: "GetTask" }, { jsonrpc: "2.0", method: "GetTask" }])
		expect(readRpcRequest(bad)).toEqual(expect.objectContaining({ code: RPC_ERRORS.invalidRequest }))
})

it("reads a text message, its hop count and sender from Kimchi's metadata, and blocks unless asked not to", () => {
	expect(readSendRequest(message())).toEqual({
		message: message().message,
		text: "Run the tests.",
		hops: 0,
		from: undefined,
		returnImmediately: false,
	})
	const fromKimchi = readSendRequest({
		...message({ parts: [{ text: "One" }, { text: "Two", mediaType: "text/markdown" }] }),
		configuration: { returnImmediately: true },
	})
	expect(fromKimchi).toEqual(expect.objectContaining({ text: "One\nTwo", returnImmediately: true }))
	expect(readSendRequest(message({ metadata: { kimchi: { hops: 3, from: { name: " shop " } } } }))).toEqual(
		expect.objectContaining({ hops: 3, from: "shop" }),
	)
})

it("refuses parts other than text with the spec's content type error, and bad fields as invalid params", () => {
	for (const part of [{ url: "https://example.com/a.png" }, { data: { a: 1 } }, { raw: "AAAA" }])
		expect(readSendRequest(message({ parts: [{ text: "see" }, part] }))).toEqual({
			code: RPC_ERRORS.contentTypeNotSupported,
			message: "Only text parts are supported",
		})
	for (const bad of [
		{},
		message({ messageId: "" }),
		message({ role: "ROLE_AGENT" }),
		message({ parts: [] }),
		message({ taskId: 4 }),
		message({ metadata: { kimchi: { hops: -1 } } }),
		{ ...message(), configuration: { returnImmediately: "yes" } },
	])
		expect(readSendRequest(bad)).toEqual(expect.objectContaining({ code: RPC_ERRORS.invalidParams }))
})

it("reads a task id, and a peer's task only when its state is one the spec names", () => {
	expect(readTaskId({ id: "t1" })).toBe("t1")
	expect(readTaskId({ id: "" })).toEqual(expect.objectContaining({ code: RPC_ERRORS.invalidParams }))
	const task = { id: "t1", contextId: "c1", status: { state: "TASK_STATE_COMPLETED" } }
	expect(readTask(task)).toBe(task)
	expect(readTask({ ...task, status: { state: "completed" } })).toBeUndefined()
	expect(readTask({ ...task, artifacts: "x" })).toBeUndefined()
	expect(readTask({ status: task.status })).toBeUndefined()
})
