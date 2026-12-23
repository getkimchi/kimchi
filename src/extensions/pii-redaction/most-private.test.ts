import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { invalidateJsonCache } from "../../config/json.js"
import { resetOrgPolicyForTests } from "../../org-policy.js"
import { setOrgPolicyForTests } from "../../org-policy.test-utils.js"
import { getResourceSettingsPath } from "../../resources/store.js"
import { getMostPrivateRedaction } from "./config.js"
import { redactObjectStringsMostPrivate, redactObjectStringsStrict, resetRedactorEngine } from "./redactor.js"
import { PII_REDACTION_RESOURCE_ID } from "./resource.js"

let directory: string

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "most-private-redaction-"))
	vi.stubEnv("KIMCHI_CODING_AGENT_DIR", directory)
	vi.stubEnv("KIMCHI_ENABLE_RESOURCES", "")
	resetRedactorEngine()
})

afterEach(() => {
	resetRedactorEngine()
	resetOrgPolicyForTests()
	vi.unstubAllEnvs()
	rmSync(directory, { recursive: true, force: true })
})

function writeSettings(redaction: unknown): void {
	writeFileSync(join(directory, "settings.json"), JSON.stringify({ redaction }))
	invalidateJsonCache(getResourceSettingsPath())
	resetRedactorEngine()
}

describe("most-private report redaction", () => {
	it("ignores local and managed OFF states but applies custom entities from both", async () => {
		writeSettings({
			categories: { credentials: "off" },
			entities: { EMAIL_ADDRESS: "off", LOCAL_MARKER: "off" },
			customEntities: [{ name: "LOCAL_MARKER", category: "identity_documents", pattern: "LOCAL\\d{4}" }],
		})
		await setOrgPolicyForTests({
			redaction: {
				categories: { person_data: "off" },
				entities: { ACME_MARKER: "off" },
				customEntities: [{ name: "ACME_MARKER", category: "identity_documents", pattern: "ACME\\d{4}" }],
			},
		})
		const input = { value: "alice@example.com LOCAL1234 ACME5678" }
		const before = await redactObjectStringsStrict(input)
		expect(before.value).toContain("alice@example.com")
		expect(before.value).toContain("LOCAL1234")
		expect(before.value).toContain("ACME5678")

		const privateResult = await redactObjectStringsMostPrivate(input)
		expect(privateResult.value).not.toContain("alice@example.com")
		expect(privateResult.value).not.toContain("LOCAL1234")
		expect(privateResult.value).not.toContain("ACME5678")
		expect(privateResult.value).toContain("[REDACTED-LOCAL_MARKER]")
		expect(privateResult.value).toContain("[REDACTED-ACME_MARKER]")
		expect((await redactObjectStringsStrict(input)).value).toBe(before.value)
	})

	it("gives the legacy exclusion list no effect", async () => {
		writeSettings({ excludedEntities: ["EMAIL_ADDRESS"] })
		expect(await redactObjectStringsStrict("alice@example.com")).toBe("alice@example.com")
		expect(getMostPrivateRedaction().disabledEntities.size).toBe(0)
		expect(await redactObjectStringsMostPrivate("alice@example.com")).toBe("[REDACTED-EMAIL_ADDRESS]")
	})

	it("propagates local validation errors", () => {
		writeSettings({ entities: { NOT_A_REAL_ENTITY: "off" } })
		expect(() => getMostPrivateRedaction()).toThrow(/unknown entity/)
	})

	it("reads local custom entities under a resource lock while ignoring local states", async () => {
		writeSettings({
			categories: { credentials: "off" },
			customEntities: [{ name: "LOCAL_MARKER", category: "identity_documents", pattern: "LOCAL\\d{4}" }],
		})
		await setOrgPolicyForTests({
			resources: { [PII_REDACTION_RESOURCE_ID]: "FORCE_OFF" },
			redaction: {
				customEntities: [{ name: "ACME_MARKER", category: "identity_documents", pattern: "ACME\\d{4}" }],
			},
		})
		const names = getMostPrivateRedaction().customPatterns.map((entity) => entity.name)
		expect(names).toEqual(expect.arrayContaining(["LOCAL_MARKER", "ACME_MARKER"]))
		expect(await redactObjectStringsMostPrivate("LOCAL1234 ACME5678 alice@example.com")).toBe(
			"[REDACTED-LOCAL_MARKER] [REDACTED-ACME_MARKER] [REDACTED-EMAIL_ADDRESS]",
		)
	})

	it("uses only managed custom entities when a locked local file is invalid", async () => {
		writeSettings({ entities: { NOT_A_REAL_ENTITY: "off" } })
		await setOrgPolicyForTests({
			resources: { [PII_REDACTION_RESOURCE_ID]: "FORCE_OFF" },
			redaction: {
				customEntities: [{ name: "ACME_MARKER", category: "identity_documents", pattern: "ACME\\d{4}" }],
			},
		})
		expect(() => getMostPrivateRedaction()).not.toThrow()
		expect(getMostPrivateRedaction().customPatterns.map((entity) => entity.name)).toEqual(["ACME_MARKER"])
	})
})
