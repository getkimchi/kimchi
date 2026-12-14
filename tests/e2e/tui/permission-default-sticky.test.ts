import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "@microsoft/tui-test"
import { STARTUP_TIMEOUT_MS, waitForText } from "./support/assertions.js"
import {
	createKimchiFixture,
	launchKimchi,
	markAsUpgradedInstall,
	PROMPT_READY,
	readHarnessSettings,
	stopKimchi,
	TUI_TEST_CONFIG,
} from "./support/kimchi-fixture.js"

// Permission-mode default and stickiness in a real TUI process: a fresh
// install starts in the built-in auto default, a shift+tab choice is written
// to the user's global permissions.json, and a restarted harness (new process,
// new session) resolves the saved mode. On an install upgrading from the old
// built-in default, the startup migration removes a product-written "default"
// once, records that in settings.json, and tells the user once.

test.use(TUI_TEST_CONFIG)

/** The user-level permission config inside a TUI fixture home. */
function userPermissions(homeDir: string): string {
	return join(homeDir, ".config", "kimchi", "harness", "permissions.json")
}

/** Poll the user-level permissions.json until it saves `mode`; return its parsed content. */
async function waitForSavedMode(homeDir: string, mode: string): Promise<Record<string, unknown>> {
	const deadline = Date.now() + STARTUP_TIMEOUT_MS
	let last: unknown
	while (Date.now() < deadline) {
		const path = userPermissions(homeDir)
		last = existsSync(path) ? JSON.parse(readFileSync(path, "utf-8")) : undefined
		if ((last as Record<string, unknown> | undefined)?.defaultMode === mode) return last as Record<string, unknown>
		await new Promise((resolve) => setTimeout(resolve, 100))
	}
	throw new Error(`defaultMode ${mode} not saved within ${STARTUP_TIMEOUT_MS}ms; last: ${JSON.stringify(last)}`)
}

/** No KIMCHI_PERMISSIONS override: the mode comes from config/built-in default. */
const NO_MODE_ENV = { KIMCHI_PERMISSIONS: "" }

test("fresh session starts in auto and a shift+tab choice survives a real restart", async ({ terminal }) => {
	const exitMarker = "__PERMISSION_STICKY_FIRST_EXIT__"
	const fixture = await createKimchiFixture({ responses: [{ stream: ["Understood."] }] })

	try {
		// First process: fresh home, no saved permission preference.
		launchKimchi(terminal, fixture, [], NO_MODE_ENV, { exitMarker })
		await waitForText(terminal, PROMPT_READY, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })

		// Fresh install: settings.json carries the migration marker from the
		// first-run seeding and no defaultMode is pinned, so the built-in default applies.
		expect(existsSync(userPermissions(fixture.homeDir))).toBe(false)
		expect(readHarnessSettings(fixture.homeDir).permissionModeMigration).toBe(1)
		await waitForText(terminal, /auto(?: → shift\+tab)? · basic\b/, {
			timeoutMs: STARTUP_TIMEOUT_MS,
			full: false,
		})

		// The user cycles the mode with shift+tab: auto → yolo.
		terminal.write("\x1b[Z")
		await waitForText(terminal, /yolo(?: → shift\+tab)? · basic\b/, { timeoutMs: 5_000, full: false })
		// The mode is saved in the background after the status line updates: wait for it.
		expect(await waitForSavedMode(fixture.homeDir, "yolo")).toEqual({ defaultMode: "yolo" })

		terminal.submit("/quit")
		await waitForText(terminal, exitMarker, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })

		// Restarted process, new session, same home: the saved default wins.
		launchKimchi(terminal, fixture, [], NO_MODE_ENV)
		await waitForText(terminal, PROMPT_READY, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
		await waitForText(terminal, /yolo(?: → shift\+tab)? · basic\b/, {
			timeoutMs: STARTUP_TIMEOUT_MS,
			full: false,
		})
	} finally {
		await stopKimchi(terminal)
		await fixture.stop()
	}
})

test("an old config's product-written default is migrated to auto once", async ({ terminal }) => {
	const fixture = await createKimchiFixture({ responses: [{ stream: ["Understood."] }] })

	try {
		// What an older Kimchi left behind: saving rules baked the then-built-in
		// "default" mode into the user config.
		markAsUpgradedInstall(fixture.homeDir)
		writeFileSync(
			userPermissions(fixture.homeDir),
			JSON.stringify({ defaultMode: "default", allow: ["read"], classifierTimeoutMs: 4000 }),
		)

		launchKimchi(terminal, fixture, [], NO_MODE_ENV)
		await waitForText(terminal, PROMPT_READY, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })

		// The startup migration removed the product-written default once, kept
		// every other key, and marked settings.json so it never runs again.
		const migrated = JSON.parse(readFileSync(userPermissions(fixture.homeDir), "utf-8")) as Record<string, unknown>
		expect("defaultMode" in migrated).toBe(false)
		const allow = migrated.allow as string[] | undefined
		expect(allow?.[0]).toBe("read")
		expect(allow).toHaveLength(1)
		expect(migrated.classifierTimeoutMs).toBe(4000)
		expect("permissionModeMigration" in migrated).toBe(false)
		expect(readHarnessSettings(fixture.homeDir).permissionModeMigration).toBe(1)
		await waitForText(terminal, /auto(?: → shift\+tab)? · basic\b/, {
			timeoutMs: STARTUP_TIMEOUT_MS,
			full: false,
		})
		// The user is told once that the mode changed under them, and how to go back.
		await waitForText(terminal, "now starts in auto mode", { timeoutMs: STARTUP_TIMEOUT_MS })
	} finally {
		await stopKimchi(terminal)
		await fixture.stop()
	}
})

test("an upgraded install that never saved permissions is told once about auto", async ({ terminal }) => {
	const fixture = await createKimchiFixture({ responses: [{ stream: ["Understood."] }] })

	try {
		// Most installs never saved rules, so they have no permissions.json, yet
		// their starting mode moves from "default" to auto just the same.
		markAsUpgradedInstall(fixture.homeDir)

		launchKimchi(terminal, fixture, [], NO_MODE_ENV)
		await waitForText(terminal, PROMPT_READY, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })

		await waitForText(terminal, /auto(?: → shift\+tab)? · basic\b/, {
			timeoutMs: STARTUP_TIMEOUT_MS,
			full: false,
		})
		await waitForText(terminal, "now starts in auto mode", { timeoutMs: STARTUP_TIMEOUT_MS })
		// Nothing to migrate: no file is created, and the marker stops a repeat.
		expect(existsSync(userPermissions(fixture.homeDir))).toBe(false)
		expect(readHarnessSettings(fixture.homeDir).permissionModeMigration).toBe(1)
	} finally {
		await stopKimchi(terminal)
		await fixture.stop()
	}
})
