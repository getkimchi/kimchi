import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { defaultStoredAuthPath, readStoredBearer } from "./stored-bearer.js"

describe("readStoredBearer", () => {
	let dir: string
	let authPath: string

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "kimchi-stored-bearer-"))
		authPath = join(dir, "auth.json")
	})

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true })
	})

	function writeAuth(value: unknown): void {
		writeFileSync(authPath, JSON.stringify(value))
	}

	it("returns the SSO token and organization from an oauth entry", () => {
		writeAuth({ "kimchi-dev": { type: "oauth", access: "sso-tok", refresh: "r", expires: 1, orgId: "org-picked" } })
		expect(readStoredBearer(authPath)).toEqual({ token: "sso-tok", organizationId: "org-picked" })
	})

	it("returns no organization for an oauth entry without orgId", () => {
		writeAuth({ "kimchi-dev": { type: "oauth", access: "sso-tok" } })
		expect(readStoredBearer(authPath)).toEqual({ token: "sso-tok", organizationId: undefined })
	})

	it("treats an empty orgId as no organization", () => {
		writeAuth({ "kimchi-dev": { type: "oauth", access: "sso-tok", orgId: "" } })
		expect(readStoredBearer(authPath)).toEqual({ token: "sso-tok", organizationId: undefined })
	})

	it("returns the key from an api_key entry", () => {
		writeAuth({ "kimchi-dev": { type: "api_key", key: "k" } })
		expect(readStoredBearer(authPath)).toEqual({ token: "k" })
	})

	it("returns undefined for an api_key entry with an empty key", () => {
		writeAuth({ "kimchi-dev": { type: "api_key", key: "" } })
		expect(readStoredBearer(authPath)).toBeUndefined()
	})

	it("returns undefined for an oauth entry with an empty access token", () => {
		writeAuth({ "kimchi-dev": { type: "oauth", access: "", orgId: "org-picked" } })
		expect(readStoredBearer(authPath)).toBeUndefined()
	})

	it("returns undefined for an unknown credential type", () => {
		writeAuth({ "kimchi-dev": { type: "other", access: "x" } })
		expect(readStoredBearer(authPath)).toBeUndefined()
	})

	it("returns undefined when the file is missing", () => {
		expect(readStoredBearer(authPath)).toBeUndefined()
	})

	it("returns undefined for invalid JSON", () => {
		writeFileSync(authPath, "{ not json")
		expect(readStoredBearer(authPath)).toBeUndefined()
	})

	it("returns undefined for a JSON array", () => {
		writeAuth([{ "kimchi-dev": { type: "api_key", key: "k" } }])
		expect(readStoredBearer(authPath)).toBeUndefined()
	})

	it("returns undefined when there is no kimchi-dev entry", () => {
		writeAuth({ other: { type: "api_key", key: "k" } })
		expect(readStoredBearer(authPath)).toBeUndefined()
	})

	it("returns undefined when the kimchi-dev entry is not an object", () => {
		writeAuth({ "kimchi-dev": "k" })
		expect(readStoredBearer(authPath)).toBeUndefined()
	})
})

describe("defaultStoredAuthPath", () => {
	it("uses KIMCHI_CODING_AGENT_DIR when set", () => {
		expect(defaultStoredAuthPath({ KIMCHI_CODING_AGENT_DIR: "/x" }, "/h")).toBe(join("/x", "auth.json"))
	})

	it("falls back to the harness dir under home", () => {
		expect(defaultStoredAuthPath({}, "/h")).toBe(join("/h", ".config", "kimchi", "harness", "auth.json"))
	})
})
