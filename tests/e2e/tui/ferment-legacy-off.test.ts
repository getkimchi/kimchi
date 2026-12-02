/**
 * E2E TUI test: a default session runs the new Ferment, and `/ferment-legacy`
 * does not exist.
 *
 * With no resource overrides, `/ferment` belongs to Ferment (on by default),
 * and the legacy Ferment (V1, `extensions.ferment-legacy`) is off, so V1
 * registers no command.
 */

import { expect, test } from "@microsoft/tui-test"
import { INPUT_TIMEOUT_MS, STARTUP_TIMEOUT_MS, viewText, waitForText } from "./support/assertions.js"
import { PROMPT_READY, runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"

test.use(TUI_TEST_CONFIG)

const FERMENT_DESCRIPTION = "Set or manage a persistent session Ferment"
const V1_DESCRIPTION_PREFIX = "Legacy Ferment (V1): /ferment-legacy list"

test("default session: /ferment runs Ferment and there is no /ferment-legacy command", async ({ terminal }) => {
	await runKimchiSession(terminal, { artifactName: "ferment-legacy-off", responses: [] }, async (_fixture, trace) => {
		await waitForText(terminal, PROMPT_READY, { timeoutMs: STARTUP_TIMEOUT_MS })

		// Stage 1: /ferment with no objective reports Ferment's empty state,
		// proving Ferment is on by default and owns /ferment.
		terminal.submit("/ferment")
		await waitForText(terminal, "No Ferment is currently set.", { timeoutMs: INPUT_TIMEOUT_MS })
		trace.step("/ferment shows Ferment's empty state")

		// Stage 2: autocomplete has no /ferment-legacy. The /ferment row shows
		// for a shorter prefix, then leaves the list, which proves autocomplete
		// re-filtered for /ferment-legac before the check.
		terminal.write("/ferm")
		await waitForText(terminal, FERMENT_DESCRIPTION, { timeoutMs: INPUT_TIMEOUT_MS, full: false })
		terminal.write("ent-legac")
		await waitForText(terminal, (text) => !text.includes(FERMENT_DESCRIPTION), {
			timeoutMs: INPUT_TIMEOUT_MS,
			full: false,
		})
		expect(viewText(terminal)).not.toContain(V1_DESCRIPTION_PREFIX)
		expect(viewText(terminal)).not.toContain("Legacy Ferment (V1)")
		trace.step("autocomplete offers no /ferment-legacy")
	})
})
