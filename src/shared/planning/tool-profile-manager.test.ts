import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { createMiniEventBus } from "../../extensions/__mocks__/mini-event-bus.js"
import { createToolVisibility } from "../../extensions/prompt-construction/tool-visibility.js"
import { getToolsForProfile } from "./tool-catalog.js"
import {
	apply,
	applyCooperativeTweak,
	clearCurrentProfile,
	isProviderReadOnlyTool,
	isSnapshotAppliedThisTurn,
	reapplyCurrentProfile,
	registerReadOnlyToolProvider,
	resetAll,
} from "./tool-profile-manager.js"

const FERMENT_V2_TOOL_NAMES = ["get_ferment_v2", "update_ferment_v2"]

/** Build a fresh mock ExtensionAPI. */
const makeMockPi = (
	overrides: {
		allTools?: Array<{ name: string }>
		/** Initial active set, mirroring what upstream maintains: defaults,
		 *  user `defaultTools`, and tools upstream auto-activated at registration. */
		activeTools?: string[]
		events?: { on: (c: string, h: (d: unknown) => void) => () => void; emit: (c: string, d: unknown) => void }
	} = {},
): ExtensionAPI => {
	const on = vi.fn()
	const getAllTools = vi.fn(() => overrides.allTools ?? [])
	// The cooperative visibility layer calls pi.getActiveTools() and
	// pi.setActiveTools() when applying a disable vote. Provide a real list
	// backed by the same mock so disabling a tool before apply() records the
	// vote correctly.
	let activeTools: string[] = overrides.activeTools ?? []
	const getActiveTools = vi.fn(() => activeTools)
	const wrappedSetActiveTools = vi.fn((names: string[]) => {
		activeTools = [...names]
	})
	return {
		setActiveTools: wrappedSetActiveTools,
		on,
		getAllTools,
		getActiveTools,
		events: overrides.events ?? createMiniEventBus().events,
	} as unknown as ExtensionAPI
}

const mockIsDefaultToolEnabled = vi.fn((_name: string) => true)
vi.mock("../../settings-watcher.js", () => ({
	isDefaultToolEnabled: (name: string) => mockIsDefaultToolEnabled(name),
}))

// Reset module-level state before every test so runs are fully independent
// even though the ESM module is evaluated once per VM.
beforeEach(() => {
	resetAll()
	mockIsDefaultToolEnabled.mockReset().mockReturnValue(true)
})

describe("apply", () => {
	it("(a) calls setActiveTools with the correct tool names and sets the snapshot flag", () => {
		const pi = makeMockPi()
		const profile = "planning-adhoc"
		const expectedTools = getToolsForProfile(profile).map((t) => t.name)

		apply(profile, "adhoc", pi)

		expect(pi.setActiveTools).toHaveBeenCalledOnce()
		expect(pi.setActiveTools).toHaveBeenCalledWith(expectedTools)
		expect(isSnapshotAppliedThisTurn(pi)).toBe(true)
	})

	it("keeps bash_control beside bash even when a defaultTools setting does not name it", () => {
		// A user-set defaultTools list resolves to the named builtins; it
		// can never include bash_control (not a builtin). The pair must
		// still move together: bash kept ⇒ bash_control kept.
		const pi = makeMockPi()
		mockIsDefaultToolEnabled.mockImplementation((name: string) => name !== "bash_control")

		apply("planning-adhoc", "adhoc", pi)

		const active = vi.mocked(pi.setActiveTools).mock.calls[0][0]
		expect(active).toContain("bash")
		expect(active).toContain("bash_control")
	})

	it("drops the whole bash pair when defaultTools disables bash", () => {
		const pi = makeMockPi()
		// A resolved defaultTools list with `-bash`: neither member is
		// included (bash_control is never a named builtin).
		mockIsDefaultToolEnabled.mockImplementation((name: string) => name !== "bash" && name !== "bash_control")

		apply("planning-adhoc", "adhoc", pi)

		const active = vi.mocked(pi.setActiveTools).mock.calls[0][0]
		expect(active).not.toContain("bash")
		expect(active).not.toContain("bash_control")
	})

	it("planning profiles admit read-only-qualified provider names", () => {
		const pi = makeMockPi()
		const unregister = registerReadOnlyToolProvider(pi, () => ["srv_get_issue"])

		apply("planning-adhoc", "adhoc", pi)
		expect(vi.mocked(pi.setActiveTools).mock.calls[0][0]).toContain("srv_get_issue")

		// once the provider is gone the catalog-only surface returns
		unregister()
		reapplyCurrentProfile(pi)
		expect(vi.mocked(pi.setActiveTools).mock.calls[1][0]).not.toContain("srv_get_issue")
	})

	it("provider errors never break the planning snapshot", () => {
		const pi = makeMockPi()
		registerReadOnlyToolProvider(pi, () => {
			throw new Error("provider blew up")
		})
		registerReadOnlyToolProvider(pi, () => ["srv_get_issue"])

		expect(() => apply("planning-adhoc", "adhoc", pi)).not.toThrow()
		expect(vi.mocked(pi.setActiveTools).mock.calls[0][0]).toContain("srv_get_issue")
	})

	it("respects defaultTools: `-write` keeps write out of registry-derived snapshots", () => {
		// defaultTools:["-write"] deactivates write at session construction; a
		// profile snapshot unioning getAllTools() must not re-activate it.
		mockIsDefaultToolEnabled.mockImplementation((name) => name !== "write")
		const pi = makeMockPi({ allTools: [{ name: "read" }, { name: "bash" }, { name: "write" }] })

		apply("planning-adhoc", "adhoc", pi)
		expect(vi.mocked(pi.setActiveTools).mock.calls[0][0]).not.toContain("write")
	})

	it("a provider registered on one pi never surfaces in another pi's snapshot", () => {
		const dapPi = makeMockPi()
		const fermentPi = makeMockPi()
		registerReadOnlyToolProvider(dapPi, () => ["srv_get_issue"])

		apply("planning-adhoc", "adhoc", fermentPi)
		expect(vi.mocked(fermentPi.setActiveTools).mock.calls[0][0]).not.toContain("srv_get_issue")
		expect(isProviderReadOnlyTool(fermentPi, "srv_get_issue")).toBe(false)
	})

	it("shares exact read-only names between extension wrappers in the same session", () => {
		const { events } = createMiniEventBus()
		const mcpPi = makeMockPi({ events })
		const permissionsPi = makeMockPi({ events })
		const unregister = registerReadOnlyToolProvider(mcpPi, () => ["atlassian_getJiraIssue"])
		expect(isProviderReadOnlyTool(permissionsPi, "atlassian_getJiraIssue")).toBe(true)
		expect(isProviderReadOnlyTool(permissionsPi, "atlassian_getjiraissue")).toBe(false)
		unregister()
		expect(isProviderReadOnlyTool(permissionsPi, "atlassian_getJiraIssue")).toBe(false)
	})

	it("plan-mode exit restores visibility-released tools without another profile apply", () => {
		const hidden = ["bash", "edit", "write", "codemode"]
		const active = ["read", "grep", "find", "ls", ...hidden]
		const pi = makeMockPi({ activeTools: [...active], allTools: [...active, "tool_search"].map((name) => ({ name })) })
		const visibility = createToolVisibility(pi)

		visibility.disable(hidden)
		apply("planning-adhoc", "adhoc", pi)
		visibility.enable(hidden)
		clearCurrentProfile(pi)

		for (const name of hidden) expect(pi.getActiveTools()).toContain(name)
		expect(pi.getActiveTools()).not.toContain("tool_search")
		expect(reapplyCurrentProfile(pi)).toBe(false)
	})

	it("planning-adhoc profile includes Ferment V2 state tools and excludes write tools", () => {
		const pi = makeMockPi()

		apply("planning-adhoc", "adhoc", pi)

		const calledWith = (pi.setActiveTools as ReturnType<typeof vi.fn>).mock.calls[0][0] as string[]
		for (const name of FERMENT_V2_TOOL_NAMES) {
			expect(calledWith).toContain(name)
		}
		for (const name of ["edit", "write"]) {
			expect(calledWith).not.toContain(name)
		}
	})

	it("applyCore on a PEER pi excludes a cross-extension vote cast on the shared bus", () => {
		// pi-mono hands each extension its own ExtensionAPI; a full-toolset
		// snapshot taken under another extension's pi must still respect votes
		// DAP cast under DAP's pi. The shared synchronous bus is the session
		// identity, exactly as in the real runner (resource-loader creates one
		// bus per session).
		const handlers = new Map<string, Set<(d: unknown) => void>>()
		const events = {
			on: (c: string, h: (d: unknown) => void) => {
				const set = handlers.get(c) ?? new Set()
				set.add(h)
				handlers.set(c, set)
				return () => set.delete(h)
			},
			emit: (c: string, d: unknown) => {
				for (const h of [...(handlers.get(c) ?? [])]) h(d)
			},
		}
		const dapPi = makeMockPi({ allTools: [{ name: "bash" }, { name: "edit" }], events })
		const profilePi = makeMockPi({
			allTools: [{ name: "bash" }, { name: "edit" }],
			activeTools: ["bash", "edit"],
			events,
		})

		// DAP votes to defer a tool under its own pi at session_start.
		createToolVisibility(dapPi).disable(["bash"])

		// Another extension applies the Plan profile under ITS pi. The vote must
		// be visible cross-pi, so the snapshot must NOT re-surface bash.
		apply("planning-adhoc", "adhoc", profilePi)

		const calledWith = (profilePi.setActiveTools as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0] as string[]
		expect(calledWith).not.toContain("bash")
		expect(calledWith).toContain("read")
	})
})

describe("applyCooperativeTweak", () => {
	it("(b) is a no-op (returns false, does not call setActiveTools) after apply() has been called", () => {
		const pi = makeMockPi()

		// Apply the snapshot first.
		apply("planning-adhoc", "adhoc", pi)
		vi.clearAllMocks()

		const result = applyCooperativeTweak(pi, ["some_tool"])

		expect(result).toBe(false)
		expect(pi.setActiveTools).not.toHaveBeenCalled()
	})

	it("(c) applies the tweak and calls setActiveTools when no snapshot has been applied this turn", () => {
		const pi = makeMockPi()

		// No apply() call — this is the "no snapshot this turn" condition.
		// Use flat string-array form.
		const tools = ["tool_alpha", "tool_beta"]

		const result = applyCooperativeTweak(pi, tools)

		expect(result).toBe(true)
		expect(pi.setActiveTools).toHaveBeenCalledOnce()
		expect(pi.setActiveTools).toHaveBeenCalledWith(tools)
	})
})

describe("installTurnBoundaryReset", () => {
	it("(d) resets the snapshot-applied flag when the 'turn_start' handler fires", () => {
		const pi = makeMockPi()

		// Confirm the flag is initially false.
		expect(isSnapshotAppliedThisTurn(pi)).toBe(false)

		// Apply a snapshot (calls installTurnBoundaryReset internally).
		apply("planning-adhoc", "adhoc", pi)
		expect(isSnapshotAppliedThisTurn(pi)).toBe(true)

		// The handler was registered as pi.on('turn_start', <handler>).
		// Capture it from the mock call.
		expect(pi.on).toHaveBeenCalledWith("turn_start", expect.any(Function))
		const mockOn = pi.on as unknown as { mock: { calls: Array<[string, () => void]> } }
		const found = mockOn.mock.calls.find((call) => call[0] === "turn_start")
		if (!found) throw new Error("pi.on was not called with 'turn_start'")
		const turnStartHandler = found[1]

		// Simulate the turn boundary by invoking the handler.
		turnStartHandler()

		// Flag must be cleared.
		expect(isSnapshotAppliedThisTurn(pi)).toBe(false)
	})
})

describe("per-session snapshot flag", () => {
	it("a snapshot in one session does not suppress another session's cooperative tweaks", () => {
		const piA = makeMockPi()
		const piB = makeMockPi()

		apply("planning-adhoc", "adhoc", piA)

		expect(isSnapshotAppliedThisTurn(piA)).toBe(true)
		expect(isSnapshotAppliedThisTurn(piB)).toBe(false)
		// Regression: the flag used to be process-global, so a deferred
		// resnapshot in one session dropped another session's cooperative tweaks.
		expect(applyCooperativeTweak(piB, ["b_tool"])).toBe(true)
	})

	it("turn_start resets only the session whose turn started", () => {
		const piA = makeMockPi()
		const piB = makeMockPi()
		apply("planning-adhoc", "adhoc", piA)
		apply("planning-adhoc", "adhoc", piB)

		const lastTurnStartHandler = (pi: ExtensionAPI) => {
			const mockOn = pi.on as unknown as { mock: { calls: Array<[string, () => void]> } }
			const found = mockOn.mock.calls.filter((call) => call[0] === "turn_start").at(-1)
			if (!found) throw new Error("pi.on was not called with 'turn_start'")
			return found[1]
		}
		lastTurnStartHandler(piA)()

		expect(isSnapshotAppliedThisTurn(piA)).toBe(false)
		expect(isSnapshotAppliedThisTurn(piB)).toBe(true)
	})
})

describe("reapplyCurrentProfile", () => {
	it("re-applies a planning profile without exposing newly registered MCP tools", () => {
		const pi = makeMockPi({ allTools: [{ name: "read" }] })
		apply("planning-adhoc", "adhoc", pi)

		;(pi.getAllTools as ReturnType<typeof vi.fn>).mockReturnValue([
			{ name: "read" },
			{ name: "mcp" },
			{ name: "server_get_record" },
		])
		vi.clearAllMocks()

		const reapplied = reapplyCurrentProfile(pi)

		expect(reapplied).toBe(true)
		expect(pi.setActiveTools).toHaveBeenCalledOnce()
		const calledWith = (pi.setActiveTools as ReturnType<typeof vi.fn>).mock.calls[0][0] as string[]
		expect(calledWith).not.toContain("mcp")
		expect(calledWith).not.toContain("server_get_record")
		expect(calledWith).toContain("read")
	})

	it("returns false and does not call setActiveTools when no profile was applied", () => {
		const pi = makeMockPi()

		const reapplied = reapplyCurrentProfile(pi)

		expect(reapplied).toBe(false)
		expect(pi.setActiveTools).not.toHaveBeenCalled()
	})
})

describe("tool-surface debug logging", () => {
	it("stays silent unless KIMCHI_DEBUG_TOOL_SURFACE=1, then logs the applied diff", () => {
		const debugSpy = vi.spyOn(console, "debug").mockImplementation(() => {})
		try {
			// Flag off: no logging.
			delete process.env.KIMCHI_DEBUG_TOOL_SURFACE
			apply("planning-adhoc", "adhoc", makeMockPi({ allTools: [{ name: "read" }, { name: "bash" }] }))
			expect(debugSpy).not.toHaveBeenCalled()

			// Flag on: the first planning apply logs its additions.
			process.env.KIMCHI_DEBUG_TOOL_SURFACE = "1"
			const pi = makeMockPi({ allTools: [{ name: "read" }, { name: "bash" }], activeTools: [] })
			apply("planning-adhoc", "adhoc", pi)
			expect(debugSpy).toHaveBeenCalledTimes(1)
			const line = debugSpy.mock.calls[0]?.[0] as string
			expect(line).toContain("[tool-surface] apply profile=planning-adhoc")
			expect(line).toContain("trigger=apply")
			expect(line).toContain("added=[")
			expect(line).toContain("read")
			expect(line).toContain("bash")

			// Same-profile re-apply: nothing new added.
			apply("planning-adhoc", "adhoc", pi)
			const second = debugSpy.mock.calls[1]?.[0] as string
			expect(second).not.toContain("added=[")
		} finally {
			delete process.env.KIMCHI_DEBUG_TOOL_SURFACE
			debugSpy.mockRestore()
		}
	})
})
