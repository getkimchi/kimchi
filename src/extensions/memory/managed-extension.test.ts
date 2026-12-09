import { describe, expect, it, vi } from "vitest"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import { resolveMemoryBackendSelection } from "./backend-selection.js"
import { createManagedMemoryExtension } from "./managed-extension.js"

function selection(localEnabled: boolean, remoteEnabled: boolean, remoteCapable = true) {
	return resolveMemoryBackendSelection({ localEnabled, remoteEnabled, processEnabled: true, remoteCapable })
}

function rig(kind: "local" | "remote" | "none", remoteCapable = true) {
	const api = createExtensionApi()
	const local = vi.fn((pi) => {
		pi.registerCommand("memory", { description: "local", handler: async () => undefined })
	})
	const remote = vi.fn((pi) => {
		pi.registerCommand("memory", { description: "remote", handler: async () => undefined })
	})
	const factory = createManagedMemoryExtension({
		resolveSelection: () =>
			kind === "local"
				? selection(true, false, remoteCapable)
				: kind === "remote"
					? selection(false, true, remoteCapable)
					: selection(false, false, remoteCapable),
		createLocalExtension: () => local,
		createRemoteExtension: () => remote,
	})
	factory(api.api)
	return { api, local, remote }
}

describe("createManagedMemoryExtension", () => {
	it("installs Local only when Local is selected", () => {
		const { local, remote, api } = rig("local")
		expect(local).toHaveBeenCalledTimes(1)
		expect(remote).not.toHaveBeenCalled()
		expect(api.getRegisteredCommand("memory").description).toBe("local")
	})

	it("installs Remote only when Remote is selected", () => {
		const { local, remote, api } = rig("remote")
		expect(local).not.toHaveBeenCalled()
		expect(remote).toHaveBeenCalledTimes(1)
		expect(api.getRegisteredCommand("memory").description).toBe("remote")
	})

	it("installs neither backend when disabled, conflicting, or capability-required", () => {
		for (const remoteCapable of [true, false]) {
			const { local, remote, api } = rig("none", remoteCapable)
			expect(local).not.toHaveBeenCalled()
			expect(remote).not.toHaveBeenCalled()
			// Only the inert flag registration remains, so --memory stays known.
			expect(api.getRegisteredTools()).toHaveLength(0)
			expect(api.api.registerFlag).toHaveBeenCalledWith("memory", expect.any(Object))
			expect(() => api.getRegisteredCommand("memory")).toThrow()
			expect(api.getActiveToolNames()).toEqual([])
		}
	})

	it("is idempotent per ExtensionAPI so dual gating cannot double-load", () => {
		const api = createExtensionApi()
		const local = vi.fn()
		const factory = createManagedMemoryExtension({
			resolveSelection: () => selection(true, false),
			createLocalExtension: () => local,
		})
		factory(api.api)
		factory(api.api)
		expect(local).toHaveBeenCalledTimes(1)
	})

	it("keeps a capability-required client from loading the Local fallback", () => {
		const api = createExtensionApi()
		const local = vi.fn()
		const remote = vi.fn()
		const factory = createManagedMemoryExtension({
			remoteCapable: false,
			resolveSelection: () => selection(true, true, false),
			createLocalExtension: () => local,
			createRemoteExtension: () => remote,
		})
		factory(api.api)
		expect(local).not.toHaveBeenCalled()
		expect(remote).not.toHaveBeenCalled()
	})
})
