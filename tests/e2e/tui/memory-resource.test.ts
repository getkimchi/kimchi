import { createHash } from "node:crypto"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "@microsoft/tui-test"
import type { Terminal } from "@microsoft/tui-test/lib/terminal/term.js"
import { STREAM_TIMEOUT_MS, viewText, waitForText } from "./support/assertions.js"
import {
	createKimchiFixture,
	createKimchiSessionController,
	PROMPT_READY,
	runKimchiSession,
	stopKimchi,
	TUI_TEST_CONFIG,
} from "./support/kimchi-fixture.js"

test.use(TUI_TEST_CONFIG)

const FIXTURE_API_KEY = "fake"

test("Memory is visible and default-off in Extensions, and enabling applies after restart", async ({ terminal }) => {
	const fixture = await createKimchiFixture({
		artifactName: "memory-resource-opt-in",
		responses: [],
		env: { KIMCHI_MEMORY_CAPTURE: "off" },
	})
	const session = createKimchiSessionController(terminal, fixture, {
		extraEnv: { ...fixture.seedEnv, KIMCHI_MEMORY_CAPTURE: "off" },
	})
	try {
		await session.start()
		await selectMemoryInExtensions(terminal)
		expect(viewText(terminal)).toMatch(/○ Memory\s+↻\s+disabled/)

		terminal.submit("")
		await waitForText(terminal, /● Memory\s+↻\s+enabled/, { full: false })
		const settings = JSON.parse(readFileSync(join(fixture.agentDir, "settings.json"), "utf8")) as {
			resources?: Record<string, boolean>
		}
		expect(settings.resources?.["extensions.memory"]).toBe(true)
		terminal.keyEscape()
		await waitForText(terminal, PROMPT_READY, { full: false })

		await session.restart()
		terminal.write("/memory")
		await waitForText(terminal, "/memory")
		terminal.submit("")
		await waitForText(terminal, "Memory storage:", { full: false, timeoutMs: STREAM_TIMEOUT_MS })
	} finally {
		await session.quit().catch(() => {})
		await stopKimchi(terminal).catch(() => {})
		await fixture.stop()
	}
})

test("an org FORCE_ON shows Memory enabled and locked in Extensions and loads /memory", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "memory-resource-force-on",
			responses: [],
			env: { KIMCHI_MEMORY_CAPTURE: "off" },
			seedHome(homeDir) {
				const fingerprint = createHash("sha256").update(FIXTURE_API_KEY).digest("hex")
				writeFileSync(
					join(homeDir, ".config", "kimchi", "org-policy.json"),
					`${JSON.stringify({
						keyFingerprint: fingerprint,
						orgId: "org-e2e",
						fetchedAt: Date.now(),
						policy: { resources: { "extensions.memory": "FORCE_ON" } },
					})}\n`,
				)
			},
		},
		async (fixture, trace) => {
			await selectMemoryInExtensions(terminal)
			expect(viewText(terminal)).toMatch(/● Memory\s+↻\s+enabled \(org-locked\)/)
			expect(viewText(terminal)).toContain("locked on (it cannot be disabled locally)")
			trace.step("Memory is enabled and org-locked in the normal Extensions tab")

			terminal.submit("")
			expect(viewText(terminal)).toMatch(/● Memory\s+↻\s+enabled \(org-locked\)/)
			const settings = JSON.parse(readFileSync(join(fixture.agentDir, "settings.json"), "utf8")) as {
				resources?: Record<string, boolean>
			}
			expect(settings.resources?.["extensions.memory"]).toBeUndefined()
			trace.step("toggle cannot override FORCE_ON")

			terminal.keyEscape()
			await waitForText(terminal, PROMPT_READY, { full: false })
			terminal.write("/memory")
			await waitForText(terminal, "/memory")
			terminal.submit("")
			await waitForText(terminal, "Memory storage:", { full: false, timeoutMs: STREAM_TIMEOUT_MS })
			trace.step("FORCE_ON loaded the memory command at startup")
		},
	)
})

async function selectMemoryInExtensions(terminal: Terminal): Promise<void> {
	terminal.submit("/resources")
	await waitForText(terminal, "Kimchi resources", { timeoutMs: STREAM_TIMEOUT_MS })
	for (let attempt = 0; attempt < 16; attempt++) {
		if (viewText(terminal).includes("Built-in Kimchi feature modules.")) break
		terminal.keyRight()
		await new Promise((resolve) => setTimeout(resolve, 100))
	}
	if (!viewText(terminal).includes("Built-in Kimchi feature modules.")) {
		throw new Error(`Could not open the Extensions tab:\n${viewText(terminal)}`)
	}

	for (let attempt = 0; attempt < 60; attempt++) {
		if (viewText(terminal).includes("extensions.memory — Applies after restart.")) return
		terminal.keyDown()
		await new Promise((resolve) => setTimeout(resolve, 100))
	}
	throw new Error(`Memory was not selectable in the Extensions tab:\n${viewText(terminal)}`)
}
