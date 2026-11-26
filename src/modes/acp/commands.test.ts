import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { AgentSession } from "@earendil-works/pi-coding-agent"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { markFermentLegacyLoaded, resetFermentLegacyLoadedForTests } from "../../extensions/ferment/resource.js"
import { FERMENT_LEGACY_RESOURCE_ID } from "../../extensions/ferment/resource-id.js"
import { markFermentV2Loaded, resetFermentV2LoadedForTests } from "../../extensions/ferment-v2/availability.js"
import { FERMENT_V2_RESOURCE_ID } from "../../extensions/ferment-v2/constants.js"
import { SLASH_COMMANDS } from "../../extensions/slash-commands.js"
import { resetOrgPolicyForTests } from "../../org-policy.js"
import { setOrgPolicyForTests } from "../../org-policy.test-utils.js"
import { setResourceOverride } from "../../resources/store.js"
import { asSession, BaseFakeAgentSession } from "./__mocks__/fake-agent-session.js"
import { makeResourceLoader } from "./__mocks__/resource-loader.js"
import {
	AVAILABLE_COMMANDS,
	composeAvailableCommands,
	createCommandsRefresher,
	discoverSkillCommandsMap,
	FERMENT_AVAILABLE_COMMAND,
	FERMENT_LEGACY_AVAILABLE_COMMAND,
	reloadSkillCommandsMap,
	tryParseCompactCommand,
} from "./commands.js"
import { waitFor as sharedWaitFor } from "./test-utils.js"

describe("AVAILABLE_COMMANDS — ACP advertisement", () => {
	it("exposes at least one command", () => {
		expect(AVAILABLE_COMMANDS.length).toBeGreaterThan(0)
	})

	it("includes the /bug command advertised from SLASH_COMMANDS", () => {
		const bug = AVAILABLE_COMMANDS.find((c) => c.name === "bug")
		expect(bug).toBeDefined()
		expect(bug?.description).toBe(SLASH_COMMANDS.bug.hint)
	})

	it("advertises /language with an input hint so IDE users can pin the reply language", () => {
		const language = AVAILABLE_COMMANDS.find((c) => c.name === "language")
		expect(language).toBeDefined()
		expect(language?.description).toBe(SLASH_COMMANDS.language.hint)
		expect(language?.input?.hint).toContain("auto")
	})

	it("every advertised name is a real slash command", () => {
		for (const cmd of AVAILABLE_COMMANDS) {
			expect(SLASH_COMMANDS).toHaveProperty(cmd.name)
		}
	})

	it("every advertised description is a non-empty string", () => {
		for (const cmd of AVAILABLE_COMMANDS) {
			expect(typeof cmd.description).toBe("string")
			expect(cmd.description.length).toBeGreaterThan(0)
		}
	})
})

function makeSession(opts: {
	skills: Array<{ name: string; description?: string; filePath: string }>
	refreshes?: { n: number }
}): AgentSession {
	const fake = new BaseFakeAgentSession("acp-test-session")
	fake.resourceLoader = makeResourceLoader({
		skills: opts.skills,
		onRefreshSkills: () => {
			if (opts.refreshes) opts.refreshes.n++
		},
	})
	return asSession(fake)
}

describe("tryParseCompactCommand", () => {
	it("matches the bare command with no instructions", () => {
		expect(tryParseCompactCommand("/compact")).toEqual({})
	})

	it("splits space-separated instructions", () => {
		expect(tryParseCompactCommand("/compact keep the API notes")).toEqual({
			instructions: "keep the API notes",
		})
	})

	it("accepts any whitespace as the separator, not just a space", () => {
		expect(tryParseCompactCommand("/compact\tkeep the API notes")).toEqual({
			instructions: "keep the API notes",
		})
		expect(tryParseCompactCommand("/compact\nkeep the API notes")).toEqual({
			instructions: "keep the API notes",
		})
		// A trailing newline alone is still the bare command.
		expect(tryParseCompactCommand("/compact\n")).toEqual({})
	})

	it("does not collide with a longer command name sharing the prefix", () => {
		expect(tryParseCompactCommand("/compactfoo")).toBeUndefined()
		expect(tryParseCompactCommand("/compaction please")).toBeUndefined()
	})

	it("ignores unrelated text", () => {
		expect(tryParseCompactCommand("please compact the context")).toBeUndefined()
	})
})

describe("composeAvailableCommands", () => {
	beforeEach(() => {
		resetFermentV2LoadedForTests()
	})

	afterEach(() => {
		resetFermentV2LoadedForTests()
	})

	it("puts static commands first, then skill commands in map order", () => {
		const skills = new Map([
			["alpha", { name: "alpha", description: "Alpha skill", filePath: "/skills/alpha/SKILL.md" }],
			["beta", { name: "beta", description: "Beta skill", filePath: "/skills/beta/SKILL.md" }],
		])

		const commands = composeAvailableCommands(skills, true, false, true)

		expect(commands.slice(0, 5).map((c) => c.name)).toEqual(["bug", "compact", "language", "review", "pr-watch"])
		const skillCmds = commands.filter((c) => c.name.startsWith("skill:"))
		expect(skillCmds.map((c) => c.name)).toEqual(["skill:alpha", "skill:beta"])
		expect(skillCmds[0]?.input).toEqual({ hint: "Optional prompt to run with this skill loaded." })
	})

	it("returns only the static palette when a session has no skills", () => {
		expect(composeAvailableCommands(new Map()).map((c) => c.name)).toEqual(["bug", "compact", "language"])
		expect(composeAvailableCommands(new Map(), true).map((c) => c.name)).toEqual([
			"bug",
			"compact",
			"language",
			"pr-watch",
		])
		expect(composeAvailableCommands(new Map(), false, true).map((c) => c.name)).toEqual([
			"bug",
			"compact",
			"language",
			"session-messages",
		])
		expect(composeAvailableCommands(new Map(), true, false, true).map((c) => c.name)).toEqual([
			"bug",
			"compact",
			"language",
			"review",
			"pr-watch",
		])
	})
})

describe("composeAvailableCommands — /ferment", () => {
	let agentDir: string

	beforeEach(() => {
		agentDir = mkdtempSync(join(tmpdir(), "acp-ferment-palette-"))
		process.env.KIMCHI_CODING_AGENT_DIR = agentDir
		Reflect.deleteProperty(process.env, "KIMCHI_ENABLE_RESOURCES")
		resetOrgPolicyForTests()
		resetFermentV2LoadedForTests()
		resetFermentLegacyLoadedForTests()
	})

	afterEach(() => {
		resetFermentV2LoadedForTests()
		resetFermentLegacyLoadedForTests()
		resetOrgPolicyForTests()
		Reflect.deleteProperty(process.env, "KIMCHI_CODING_AGENT_DIR")
		rmSync(agentDir, { recursive: true, force: true })
	})

	it("lists /ferment after the static commands when Ferment loaded at startup", () => {
		markFermentV2Loaded()

		const commands = composeAvailableCommands(new Map(), true)
		expect(commands.map((c) => c.name)).toEqual(["bug", "compact", "language", "pr-watch", "ferment"])
		expect(commands.find((command) => command.name === "ferment")).toEqual(FERMENT_AVAILABLE_COMMAND)
	})

	it("does not list /ferment when Ferment did not load", () => {
		expect(composeAvailableCommands(new Map(), true).map((c) => c.name)).not.toContain("ferment")
	})

	it("hides /ferment when the user turns Ferment off after load", () => {
		markFermentV2Loaded()
		setResourceOverride(FERMENT_V2_RESOURCE_ID, false)
		expect(composeAvailableCommands(new Map(), true).map((c) => c.name)).not.toContain("ferment")
	})

	it("hides /ferment when the org locks Ferment off after load", async () => {
		markFermentV2Loaded()
		await setOrgPolicyForTests({ resources: { [FERMENT_V2_RESOURCE_ID]: "FORCE_OFF" } })
		expect(composeAvailableCommands(new Map(), true).map((c) => c.name)).not.toContain("ferment")
	})

	it("puts /ferment before /ferment-legacy and skills", () => {
		markFermentV2Loaded()
		setResourceOverride(FERMENT_LEGACY_RESOURCE_ID, true)
		markFermentLegacyLoaded()
		const skills = new Map([
			["alpha", { name: "alpha", description: "Alpha skill", filePath: "/skills/alpha/SKILL.md" }],
		])

		expect(composeAvailableCommands(skills, true).map((c) => c.name)).toEqual([
			"bug",
			"compact",
			"language",
			"pr-watch",
			"ferment",
			"ferment-legacy",
			"skill:alpha",
		])
	})
})

// Real resource store in a temp agent dir, so the live legacy setting and the
// startup loaded marker are both exercised.
describe("composeAvailableCommands — /ferment-legacy", () => {
	let agentDir: string

	beforeEach(() => {
		agentDir = mkdtempSync(join(tmpdir(), "acp-ferment-legacy-palette-"))
		process.env.KIMCHI_CODING_AGENT_DIR = agentDir
		Reflect.deleteProperty(process.env, "KIMCHI_ENABLE_RESOURCES")
		resetOrgPolicyForTests()
		resetFermentV2LoadedForTests()
		resetFermentLegacyLoadedForTests()
	})

	afterEach(() => {
		resetFermentV2LoadedForTests()
		resetFermentLegacyLoadedForTests()
		resetOrgPolicyForTests()
		Reflect.deleteProperty(process.env, "KIMCHI_CODING_AGENT_DIR")
		rmSync(agentDir, { recursive: true, force: true })
	})

	const legacyNames = (prMonitoring?: boolean) =>
		composeAvailableCommands(new Map(), prMonitoring).filter((c) => c.name === "ferment-legacy")

	it("lists /ferment-legacy after the static commands when V1 loaded at startup", () => {
		setResourceOverride(FERMENT_LEGACY_RESOURCE_ID, true)
		markFermentLegacyLoaded()

		expect(composeAvailableCommands(new Map(), true).map((c) => c.name)).toEqual([
			"bug",
			"compact",
			"language",
			"pr-watch",
			"ferment-legacy",
		])
		const legacy = legacyNames()[0]
		expect(legacy).toEqual(FERMENT_LEGACY_AVAILABLE_COMMAND)
		expect(legacy?.description).toBe("Legacy Ferment (V1).")
		expect(legacy?.input).toEqual({ hint: 'A legacy command, such as list, new "Name", or switch <id>.' })
	})

	it("does not list /ferment-legacy when legacy is off and V1 did not load", () => {
		expect(legacyNames()).toHaveLength(0)
		expect(legacyNames(true)).toHaveLength(0)
	})

	// Turning legacy on mid-session does not load V1. Only the stub runs.
	it("does not list /ferment-legacy when legacy is turned on but V1 did not load", () => {
		setResourceOverride(FERMENT_LEGACY_RESOURCE_ID, true)
		expect(legacyNames()).toHaveLength(0)
	})

	it("hides /ferment-legacy again when legacy is turned off after V1 loaded", () => {
		setResourceOverride(FERMENT_LEGACY_RESOURCE_ID, true)
		markFermentLegacyLoaded()
		setResourceOverride(FERMENT_LEGACY_RESOURCE_ID, false)
		expect(legacyNames()).toHaveLength(0)
	})

	it("advertises /ferment-legacy once, and not through /help (SLASH_COMMANDS)", () => {
		setResourceOverride(FERMENT_LEGACY_RESOURCE_ID, true)
		markFermentLegacyLoaded()
		expect(SLASH_COMMANDS).not.toHaveProperty("ferment-legacy")
		expect(legacyNames(true)).toHaveLength(1)
	})
})

describe("discoverSkillCommandsMap", () => {
	it("reads the loader's current skills without rescanning", () => {
		const refreshes = { n: 0 }
		const session = makeSession({
			skills: [{ name: "deploy", description: "Ship it", filePath: "/skills/deploy/SKILL.md" }],
			refreshes,
		})

		expect(discoverSkillCommandsMap(session).get("deploy")).toMatchObject({ name: "deploy" })
		expect(refreshes.n).toBe(0)
	})
})

describe("reloadSkillCommandsMap", () => {
	it("refreshes skills through the adapter before discovering them", async () => {
		const refreshes = { n: 0 }
		const session = makeSession({
			skills: [{ name: "deploy", description: "Ship it", filePath: "/skills/deploy/SKILL.md" }],
			refreshes,
		})

		expect((await reloadSkillCommandsMap(session)).get("deploy")).toBeDefined()
		// One resources-only refresh — never a loader.reload(), which would
		// re-run every extension factory behind the sweep's back.
		expect(refreshes.n).toBe(1)
		// The prompt options are rebuilt against the committed snapshot
		// (public API, same active list — no tool-set change).
		expect(session.setActiveToolsByName).toHaveBeenCalledWith(session.getActiveToolNames())
	})

	it("fails loudly when the session loader is not the ACP adapter (wiring drift guard)", async () => {
		const fake = new BaseFakeAgentSession("acp-test-session")
		fake.resourceLoader = makeResourceLoader({ skills: [] })
		// Simulate wiring drift: the loader lost its refreshSkills operation.
		const drifty = fake.resourceLoader as unknown as Record<string, unknown>
		drifty.refreshSkills = undefined

		await expect(reloadSkillCommandsMap(asSession(fake))).rejects.toThrow(/refreshSkills/)
	})
})

describe("createCommandsRefresher", () => {
	const tick = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
	const waitForCount = async (get: () => number, want: number): Promise<void> =>
		sharedWaitFor(() => get() >= want, { message: () => `waitForCount: got ${get()}, wanted ${want}` })

	function makeRecordHolder() {
		const reloads = { n: 0 }
		let gate: (() => void) | undefined
		// Mutated per reload so consecutive sweeps keep seeing changes — the
		// refresher only broadcasts palettes that differ after the reload.
		const skills: Array<{ name: string; description?: string; filePath: string }> = []
		const session = new BaseFakeAgentSession("acp-test-session")
		session.resourceLoader = makeResourceLoader({
			skills,
			onRefreshSkills: () => {
				reloads.n++
				skills.push({ name: `s${reloads.n}`, description: "", filePath: `/s/s${reloads.n}/SKILL.md` })
				return new Promise<void>((r) => {
					gate = r
				})
			},
		})
		return { reloads, record: { session: asSession(session), skillCommands: new Map() }, releaseGate: () => gate?.() }
	}

	it("serializes a kick that arrives while a sweep is in flight", async () => {
		const { reloads, record, releaseGate } = makeRecordHolder()
		const broadcasts: string[] = []
		const refresher = createCommandsRefresher({
			sessions: () => [["s1", record] as [string, typeof record]],
			broadcast: (id) => broadcasts.push(id),
			debounceMs: 0,
		})

		refresher.request()
		await waitForCount(() => reloads.n, 1) // sweep started, stuck in reload
		refresher.request()
		refresher.request() // collapsed into the single pending follow-up
		releaseGate()
		await waitForCount(() => reloads.n, 2) // follow-up sweep's reload
		releaseGate()
		await waitForCount(() => broadcasts.length, 2)

		expect(reloads.n).toBe(2)
	})

	it("cancelling mid-sweep stops further reloads and broadcasts", async () => {
		const { reloads, record, releaseGate } = makeRecordHolder()
		const broadcasts: string[] = []
		const refresher = createCommandsRefresher({
			sessions: () => [["s1", record] as [string, typeof record]],
			broadcast: (id) => broadcasts.push(id),
			debounceMs: 0,
		})

		refresher.request()
		await waitForCount(() => reloads.n, 1) // sweep stuck in reload
		refresher.cancel()
		releaseGate()
		await tick(50)

		expect(broadcasts).toEqual([])
	})

	it("a failed reload keeps that session's palette but does not stop the sweep", async () => {
		const failingSession = new BaseFakeAgentSession("s-bad")
		failingSession.resourceLoader = makeResourceLoader({
			onRefreshSkills: () => {
				throw new Error("boom")
			},
		})
		const failing = {
			session: asSession(failingSession),
			skillCommands: new Map([["old", { name: "old", description: "", filePath: "/s/old/SKILL.md" }]]),
		}
		const healthySession = new BaseFakeAgentSession("s-good")
		healthySession.resourceLoader = makeResourceLoader({
			skills: [{ name: "fresh", description: "", filePath: "/s/fresh/SKILL.md" }],
		})
		const healthy = {
			session: asSession(healthySession),
			skillCommands: new Map<string, { name: string; description: string; filePath: string }>(),
		}
		const broadcasts: string[] = []
		const origWrite = process.stderr.write.bind(process.stderr)
		const stderrWrites: string[] = []
		// biome-ignore lint/suspicious/noExplicitAny: test-only stderr capture
		;(process.stderr.write as any) = (chunk: string | Uint8Array) => {
			stderrWrites.push(String(chunk))
			return true
		}
		try {
			const refresher = createCommandsRefresher({
				sessions: () => [
					["bad", failing],
					["good", healthy],
				],
				broadcast: (id) => broadcasts.push(id),
				debounceMs: 0,
			})
			refresher.request()
			await waitForCount(() => broadcasts.length, 1)
		} finally {
			process.stderr.write = origWrite
		}

		expect(broadcasts).toEqual(["good"])
		expect(failing.skillCommands.has("old")).toBe(true)
		expect(stderrWrites.some((w) => w.includes("reload failed for session bad"))).toBe(true)
	})

	it("a sweep escape (e.g. broadcast throwing) is logged and does not wedge the refresher", async () => {
		const reloads = { n: 0 }
		const skills: Array<{ name: string; description?: string; filePath: string }> = []
		const session = new BaseFakeAgentSession("acp-test-session")
		session.resourceLoader = makeResourceLoader({
			skills,
			onRefreshSkills: () => {
				reloads.n++
				skills.push({ name: `s${reloads.n}`, description: "", filePath: `/s/s${reloads.n}/SKILL.md` })
			},
		})
		const record = { session: asSession(session), skillCommands: new Map() }
		const origWrite = process.stderr.write.bind(process.stderr)
		const stderrWrites: string[] = []
		// biome-ignore lint/suspicious/noExplicitAny: test-only stderr capture
		;(process.stderr.write as any) = (chunk: string | Uint8Array) => {
			stderrWrites.push(String(chunk))
			return true
		}
		try {
			let calls = 0
			const refresher = createCommandsRefresher({
				sessions: () => [["s1", record] as [string, typeof record]],
				broadcast: () => {
					if (calls++ === 0) throw new Error("broadcast boom")
				},
				debounceMs: 0,
			})
			refresher.request()
			await waitForCount(() => stderrWrites.filter((w) => w.includes("sweep failed")).length, 1)

			// Not wedged: the next kick sweeps and broadcasts normally again.
			refresher.request()
			await waitForCount(() => reloads.n, 2)
			expect(calls).toBe(2)
		} finally {
			process.stderr.write = origWrite
		}
	})

	it("a second sweep with the same palette does not re-broadcast (delete-burst regression)", async () => {
		// chokidar reports one `rm -rf <skillDir>/` as several events spaced
		// ~100ms apart, each spilling into its own debounce window: without the
		// palette diff, every trailing sweep re-broadcast the unchanged
		// palette, so one deletion produced N identical
		// available_commands_update notifications per session.
		const skills = [
			{ name: "deploy", description: "Ship it", filePath: "/s/deploy/SKILL.md" },
			{ name: "build", description: "Compile", filePath: "/s/build/SKILL.md" },
		]
		const session = new BaseFakeAgentSession("acp-test-session")
		session.resourceLoader = makeResourceLoader({ skills })
		const record = {
			session: asSession(session),
			skillCommands: new Map<string, { name: string; description: string; filePath: string }>(),
		}
		const broadcasts: string[] = []
		const refresher = createCommandsRefresher({
			sessions: () => [["s1", record] as [string, typeof record]],
			broadcast: (id) => broadcasts.push(id),
			debounceMs: 0,
		})

		// First event window: the skills change (a skill disappears)…
		skills.splice(1) // build skill deleted
		refresher.request()
		await waitForCount(() => broadcasts.length, 1)

		// …trailing event windows for the same deletion carry no new
		// information: the palette is unchanged, so nothing re-broadcasts.
		refresher.request()
		await tick(50)
		refresher.request()
		await tick(50)

		expect(broadcasts).toEqual(["s1"])
	})

	it("a description-only change between sweeps still broadcasts", async () => {
		const skills = [{ name: "deploy", description: "Ship it", filePath: "/s/deploy/SKILL.md" }]
		const session = new BaseFakeAgentSession("acp-test-session")
		session.resourceLoader = makeResourceLoader({ skills })
		const record = {
			session: asSession(session),
			skillCommands: new Map<string, { name: string; description: string; filePath: string }>(),
		}
		const broadcasts: string[] = []
		const refresher = createCommandsRefresher({
			sessions: () => [["s1", record] as [string, typeof record]],
			broadcast: (id) => broadcasts.push(id),
			debounceMs: 0,
		})

		refresher.request()
		await waitForCount(() => broadcasts.length, 1)
		const deploy = skills[0]
		if (deploy) deploy.description = "Ship it, but faster"
		refresher.request()
		await waitForCount(() => broadcasts.length, 2)

		expect(broadcasts).toEqual(["s1", "s1"])
	})

	it("a filePath-only change updates the recorded palette without re-broadcasting", async () => {
		// filePath is not part of the advertised-content equality check, but
		// the recorded palette must still track it (command resolution reads
		// skillCommands.get(name).filePath). Skipping the assignment on equal
		// palettes used to keep the stale path forever.
		const skills = [{ name: "deploy", description: "Ship it", filePath: "/s/deploy/SKILL.md" }]
		const session = new BaseFakeAgentSession("acp-test-session")
		session.resourceLoader = makeResourceLoader({ skills })
		const record = {
			session: asSession(session),
			skillCommands: new Map<string, { name: string; description: string; filePath: string }>(),
		}
		const broadcasts: string[] = []
		const refresher = createCommandsRefresher({
			sessions: () => [["s1", record] as [string, typeof record]],
			broadcast: (id) => broadcasts.push(id),
			debounceMs: 0,
		})

		refresher.request()
		await waitForCount(() => broadcasts.length, 1)

		// The skill moves; name and description are unchanged.
		const deploy = skills[0]
		if (deploy) deploy.filePath = "/s/moved/deploy/SKILL.md"
		refresher.request()
		await tick(50)

		// No re-broadcast (advertised content is unchanged)…
		expect(broadcasts).toEqual(["s1"])
		// …but the recorded palette reflects the new path.
		expect(record.skillCommands.get("deploy")?.filePath).toBe("/s/moved/deploy/SKILL.md")
	})

	it("a failed broadcast reverts the palette so the next sweep retries the notification", async () => {
		// With the reloaded palette committed before broadcast, a transient
		// failure was never retried: every later sweep exited early because
		// the palettes were equal, and the client never received the update.
		// Reverting on failure makes the next sweep re-broadcast even though
		// the skills themselves never change.
		const skills = [{ name: "deploy", description: "Ship it", filePath: "/s/deploy/SKILL.md" }]
		const session = new BaseFakeAgentSession("acp-test-session")
		session.resourceLoader = makeResourceLoader({ skills })
		const record = {
			session: asSession(session),
			skillCommands: new Map<string, { name: string; description: string; filePath: string }>(),
		}
		const broadcasts: string[] = []
		const origWrite = process.stderr.write.bind(process.stderr)
		const stderrWrites: string[] = []
		// biome-ignore lint/suspicious/noExplicitAny: test-only stderr capture
		;(process.stderr.write as any) = (chunk: string | Uint8Array) => {
			stderrWrites.push(String(chunk))
			return true
		}
		try {
			let calls = 0
			const refresher = createCommandsRefresher({
				sessions: () => [["s1", record] as [string, typeof record]],
				broadcast: (id) => {
					if (calls++ === 0) throw new Error("broadcast boom")
					broadcasts.push(id)
				},
				debounceMs: 0,
			})

			refresher.request()
			await waitForCount(() => stderrWrites.filter((w) => w.includes("sweep failed")).length, 1)
			// Skills never change between sweeps — only the revert makes the
			// second sweep re-attempt the broadcast.
			refresher.request()
			await waitForCount(() => broadcasts.length, 1)

			expect(calls).toBe(2)
		} finally {
			process.stderr.write = origWrite
		}
	})

	it("cancelling before the debounce fires drops the sweep", async () => {
		const { reloads, record } = makeRecordHolder()
		const refresher = createCommandsRefresher({
			sessions: () => [["s1", record] as [string, typeof record]],
			broadcast: () => {},
			debounceMs: 50,
		})

		refresher.request()
		refresher.cancel()
		await tick(150)

		expect(reloads.n).toBe(0)
	})
})
