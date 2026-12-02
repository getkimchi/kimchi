import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import { FLOW_SCENARIOS } from "./prototype-flows.js"

describe("browser host page", () => {
	it("offers every prototype scenario as a selector button", () => {
		const html = readFileSync(resolve(__dirname, "../../docs/prototypes/remote-workspace-host/index.html"), "utf8")
		for (const scenario of FLOW_SCENARIOS) expect(html).toContain(`id: "${scenario.id}"`)
	})
})
