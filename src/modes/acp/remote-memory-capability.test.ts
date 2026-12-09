import { describe, expect, it } from "vitest"
import { getClientOptedIntoRemoteMemory, REMOTE_MEMORY_CAPABILITY } from "./capabilities.js"

describe("remoteMemory ACP capability", () => {
	it("is off unless the client explicitly declares it", () => {
		expect(getClientOptedIntoRemoteMemory(undefined)).toBe(false)
		expect(getClientOptedIntoRemoteMemory({} as never)).toBe(false)
		expect(getClientOptedIntoRemoteMemory({ _meta: { "kimchi.dev": {} } } as never)).toBe(false)
		expect(
			getClientOptedIntoRemoteMemory({ _meta: { "kimchi.dev": { [REMOTE_MEMORY_CAPABILITY]: false } } } as never),
		).toBe(false)
	})

	it("is on for an explicit true declaration", () => {
		expect(
			getClientOptedIntoRemoteMemory({ _meta: { "kimchi.dev": { [REMOTE_MEMORY_CAPABILITY]: true } } } as never),
		).toBe(true)
	})
})
