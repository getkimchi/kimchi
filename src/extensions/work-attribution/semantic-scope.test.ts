import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { InputEvent } from "@earendil-works/pi-coding-agent"
import {
	closeBackends,
	createMemoryRecords,
	getNote,
	setNote,
	useBackendFactory,
} from "@getkimchi/kimchi-bridge/ledger"
import { afterEach, beforeEach, expect, it, type MockInstance, vi } from "vitest"
import type * as organizations from "../../api/organizations.js"
import * as settings from "../../config/settings.js"
import * as config from "../../config.js"
import { savePlanMarkdown } from "../../shared/planning/plan-markdown.js"
import { createCommandContext, createContext } from "../__mocks__/context.js"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import { createModel, createModelRegistry } from "../__mocks__/model-registry.js"
import { saveWorkSummary } from "../__mocks__/work-summary.js"
import {
	createWorkAttributionExtension,
	getWorkId,
	recordProviderRequest,
	workLedgerPath,
} from "../work-attribution.js"
import { installKimchiHostPorts } from "./host-ports.js"
import * as scope from "./scope.js"
import { loadWorkIntents, rememberWorkIntent, workIntentPath } from "./semantic.js"
import { flushWorkSummaries, readWorkRecords } from "./summary.js"

const WORK = "10000000-0000-4000-8000-000000000001"
const CURRENT = "20000000-0000-4000-8000-000000000002"
const ORG = "30000000-0000-4000-8000-000000000003"
const USER = "40000000-0000-4000-8000-000000000004"
let root: string
let cwd: string
let key: string
let endpoint: string
let identity: organizations.VerifyApiKeyResponse
let verifyBehavior: "identity" | "offline-once" | "offline" = "identity"
/** When set, the next verify fetch stays pending until resolved through `heldVerify`. */
let holdNextVerify = false
let heldVerify: { resolve: (identity: organizations.VerifyApiKeyResponse) => void } | undefined
let verifyFetch: MockInstance | undefined

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "kimchi-work-scope-")))
	cwd = join(root, "repo")
	mkdirSync(cwd)
	execFileSync("git", ["init", "-q", cwd])
	vi.stubEnv("PI_CODING_AGENT_DIR", join(root, "agent"))
	// The bridge pins the agent dir with realpath before saving a scope; production always has it, so create it here.
	mkdirSync(join(root, "agent"))
	// The bridge scope functions read credentials and scopes through HostPorts; install after the per-test agent dir is stubbed.
	installKimchiHostPorts()
	useBackendFactory(() => createMemoryRecords())
	saveWorkSummary(join(root, "agent"), { workId: WORK, sessions: ["seed"] })
	key = randomUUID()
	endpoint = "https://account.example/api"
	identity = { organizationId: ORG, userId: USER }
	const original = config.loadConfig()
	const endpoints = config.resolveEndpoints()
	vi.spyOn(config, "loadConfig").mockImplementation(() => ({ ...original, apiKey: key }))
	vi.spyOn(config, "resolveEndpoints").mockImplementation(() => ({ ...endpoints, platformApiUrl: endpoint }))
	vi.spyOn(settings, "readConfigSetting").mockReturnValue(true)
	verifyBehavior = "identity"
	holdNextVerify = false
	heldVerify = undefined
	// The bridge verifies the key through HostPorts' fetch (global fetch); no test reaches the network.
	verifyFetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
		if (url.includes("/api-keys:verify")) {
			if (holdNextVerify) {
				holdNextVerify = false
				return new Promise<Response>((resolve) => {
					heldVerify = {
						resolve: (id) =>
							resolve(
								new Response(JSON.stringify(id), { status: 200, headers: { "content-type": "application/json" } }),
							),
					}
				})
			}
			if (verifyBehavior === "offline" || verifyBehavior === "offline-once") {
				if (verifyBehavior === "offline-once") verifyBehavior = "identity"
				throw new Error("Offline")
			}
			return new Response(JSON.stringify(identity), { status: 200, headers: { "content-type": "application/json" } })
		}
		throw new Error(`unexpected fetch in test: ${url}`)
	})
})
afterEach(async () => {
	await flushWorkSummaries()
	closeBackends()
	useBackendFactory(null)
	vi.restoreAllMocks()
	vi.unstubAllEnvs()
	rmSync(root, { recursive: true, force: true })
})

it.each([
	"same",
	"organization",
	"actor",
	"endpoint",
	"repository",
	"missing",
])("checks the %s scope before adopting a named native plan", async (variant) => {
	const saved = savePlanMarkdown({ cwd, name: "export", planText: "# Export", workId: WORK })
	if (variant !== "missing")
		writeFileSync(
			join(root, "agent", "work", WORK, "scope.json"),
			JSON.stringify({
				version: 1,
				workId: WORK,
				repository: realpathSync(join(cwd, ".git")),
				account: { apiUrl: endpoint, organizationId: ORG, userId: USER },
			}),
		)
	if (variant === "organization") identity = { ...identity, organizationId: CURRENT }
	if (variant === "actor") identity = { ...identity, userId: CURRENT }
	if (variant === "endpoint") endpoint = "https://other.example/api"
	let implementingCwd = cwd
	if (variant === "repository") {
		implementingCwd = join(root, "other")
		execFileSync("git", ["init", "-q", implementingCwd])
	}
	const ctx = createContext({ cwd: implementingCwd })
	const api = createExtensionApi()
	createWorkAttributionExtension()(api.api)
	await api.getHandler<InputEvent>("input")({ type: "input", source: "rpc", text: `Implement ${saved.path}` }, ctx)
	if (variant === "same") expect(getWorkId(ctx)).toBe(WORK)
	else expect(getWorkId(ctx)).not.toBe(WORK)
})

it("persists authenticated account identity without storing the credential", async () => {
	await rememberWorkIntent(cwd, WORK, "Plan a CSV export")
	const raw = getNote(join(root, "agent"), WORK, "intent")
	if (raw === undefined) throw new Error("Expected an authenticated intent note")
	expect(JSON.parse(raw)).toMatchObject({
		version: 2,
		account: { apiUrl: endpoint, organizationId: ORG, userId: USER },
	})
	expect(raw).not.toContain(key)
	expect(raw).not.toContain("credentialHash")
})

it("starts separate work after an account switch and preserves the first requests' original scope", async () => {
	vi.mocked(settings.readConfigSetting).mockReturnValue(false)
	const ctx = createContext({ cwd })
	const api = createExtensionApi()
	createWorkAttributionExtension()(api.api)
	const input = api.getHandler<InputEvent>("input")
	await input({ type: "input", source: "rpc", text: "Plan the export" }, ctx)
	const first = recordProviderRequest(ctx)
	const scopePath = join(root, "agent", "work", first.workId, "scope.json")
	const originalScope = getNote(join(root, "agent"), first.workId, "scope")
	expect(originalScope).toBeDefined()
	key = randomUUID()
	identity = { organizationId: CURRENT, userId: USER }
	await input({ type: "input", source: "rpc", text: "Implement something for this account" }, ctx)
	const next = recordProviderRequest(ctx)
	expect(next.workId).not.toBe(first.workId)
	expect(getNote(join(root, "agent"), first.workId, "scope")).toBe(originalScope)
	expect(existsSync(scopePath)).toBe(false)
	const records = readWorkRecords(join(root, "agent"))
	expect(records.find((row) => row.type === "request" && row.requestId === first.requestId)?.scope).toMatchObject({
		account: { organizationId: ORG },
	})
	expect(records.find((row) => row.type === "request" && row.requestId === next.requestId)?.scope).toMatchObject({
		account: { organizationId: CURRENT },
	})
})

it("scopes a new work at its first verified input without relabelling earlier requests", async () => {
	vi.mocked(settings.readConfigSetting).mockReturnValue(false)
	verifyBehavior = "offline-once"
	const ctx = createContext({ cwd })
	const api = createExtensionApi()
	createWorkAttributionExtension()(api.api)
	const input = api.getHandler<InputEvent>("input")
	await input({ type: "input", source: "rpc", text: "Plan the export" }, ctx)
	const first = recordProviderRequest(ctx)
	const original = readWorkRecords(join(root, "agent")).find((row) => row.requestId === first.requestId)

	await input({ type: "input", source: "rpc", text: "Implement the export" }, ctx)
	const next = recordProviderRequest(ctx)
	const records = readWorkRecords(join(root, "agent"))
	expect(next.workId).toBe(first.workId)
	expect(original?.scope).toBeNull()
	expect(records.find((row) => row.requestId === first.requestId)).toEqual(original)
	expect(records.find((row) => row.requestId === next.requestId)?.scope).toMatchObject({
		account: { apiUrl: endpoint, organizationId: ORG, userId: USER },
		repository: realpathSync(join(cwd, ".git")),
	})
})

it("starts separate work when the account changes before a new work's first verified input", async () => {
	vi.mocked(settings.readConfigSetting).mockReturnValue(false)
	verifyBehavior = "offline-once"
	const ctx = createContext({ cwd })
	const api = createExtensionApi()
	createWorkAttributionExtension()(api.api)
	const input = api.getHandler<InputEvent>("input")
	await input({ type: "input", source: "rpc", text: "Plan the export" }, ctx)
	const first = recordProviderRequest(ctx)
	// The user switches to another organization's key before the next prompt.
	key = randomUUID()
	identity = { organizationId: CURRENT, userId: USER }
	await input({ type: "input", source: "rpc", text: "Implement something for this account" }, ctx)
	const next = recordProviderRequest(ctx)
	expect(next.workId).not.toBe(first.workId)
	expect(existsSync(join(root, "agent", "work", first.workId, "scope.json"))).toBe(false)
	expect(readWorkRecords(join(root, "agent")).find((row) => row.requestId === next.requestId)?.scope).toMatchObject({
		account: { organizationId: CURRENT },
	})
})

it.each([
	"a command",
	"an extension message",
])("scopes a new work before the first request of a turn started by %s", async (start) => {
	vi.mocked(settings.readConfigSetting).mockReturnValue(false)
	const ctx = createContext({ cwd })
	const api = createExtensionApi()
	createWorkAttributionExtension()(api.api)
	// Pi runs a command such as /ferment before any input event; an extension message arrives as an "extension" input.
	if (start === "an extension message")
		await api.getHandler<InputEvent>("input")({ type: "input", source: "extension", text: "Run the next step" }, ctx)
	await api.getHandler("before_agent_start")({}, ctx)
	const request = recordProviderRequest(ctx)
	expect(readWorkRecords(join(root, "agent")).find((row) => row.requestId === request.requestId)?.scope).toEqual({
		account: { apiUrl: endpoint, organizationId: ORG, userId: USER },
		repository: realpathSync(join(cwd, ".git")),
	})
})

it("starts separate work when the account changes after an extension-started turn could not verify it", async () => {
	vi.mocked(settings.readConfigSetting).mockReturnValue(false)
	verifyBehavior = "offline-once"
	const ctx = createContext({ cwd })
	const api = createExtensionApi()
	createWorkAttributionExtension()(api.api)
	await api.getHandler("before_agent_start")({}, ctx)
	const first = recordProviderRequest(ctx)
	// The first turn was sent with the earlier key, so the next account must not become this work's scope.
	key = randomUUID()
	identity = { organizationId: CURRENT, userId: USER }
	await api.getHandler<InputEvent>("input")(
		{ type: "input", source: "rpc", text: "Implement something for this account" },
		ctx,
	)
	const next = recordProviderRequest(ctx)
	expect(next.workId).not.toBe(first.workId)
	expect(existsSync(join(root, "agent", "work", first.workId, "scope.json"))).toBe(false)
	expect(readWorkRecords(join(root, "agent")).find((row) => row.requestId === next.requestId)?.scope).toMatchObject({
		account: { organizationId: CURRENT },
	})
})

it("leaves a restored unscoped work unscoped when an extension starts its turn", async () => {
	const ctx = createContext({ cwd })
	// Written by an earlier Kimchi process; that work's original account is unknown.
	mkdirSync(dirname(workLedgerPath(ctx)), { recursive: true })
	writeFileSync(
		workLedgerPath(ctx),
		`${JSON.stringify({ version: 1, type: "work", workId: WORK, sessionId: "test-session", cwd, recordedAt: new Date(0).toISOString() })}\n`,
	)
	const api = createExtensionApi()
	createWorkAttributionExtension()(api.api)
	await api.getHandler("before_agent_start")({}, ctx)
	const request = recordProviderRequest(ctx)
	expect(request.workId).toBe(WORK)
	expect(existsSync(join(root, "agent", "work", WORK, "scope.json"))).toBe(false)
	expect(readWorkRecords(join(root, "agent")).find((row) => row.requestId === request.requestId)?.scope).toBeNull()
})

it("scopes a new work from its own session, not from a child working in another folder", async () => {
	vi.mocked(settings.readConfigSetting).mockReturnValue(false)
	const parent = createContext({ cwd })
	const parentApi = createExtensionApi()
	createWorkAttributionExtension()(parentApi.api)
	const workId = getWorkId(parent)
	const other = join(root, "other")
	execFileSync("git", ["init", "-q", other])
	const child = createContext({ cwd: other, sessionManager: { getSessionId: () => "child-session" } })
	const childApi = createExtensionApi()
	createWorkAttributionExtension(workId)(childApi.api)
	await childApi.getHandler("before_agent_start")({}, child)
	expect(existsSync(join(root, "agent", "work", workId, "scope.json"))).toBe(false)
	await parentApi.getHandler("before_agent_start")({}, parent)
	expect(scope.readWorkScope(workId)?.repository).toBe(realpathSync(join(cwd, ".git")))
})

it("verifies the account once for an input and the turn it starts", async () => {
	vi.mocked(settings.readConfigSetting).mockReturnValue(false)
	verifyBehavior = "offline"
	const ctx = createContext({ cwd })
	const api = createExtensionApi()
	createWorkAttributionExtension()(api.api)
	await api.getHandler<InputEvent>("input")({ type: "input", source: "interactive", text: "Plan the export" }, ctx)
	await api.getHandler("before_agent_start")({}, ctx)
	expect(verifyFetch).toHaveBeenCalledOnce()
})

it("keeps a Git failure during optional matching off the screen and counts the input as with matching off", async () => {
	vi.spyOn(scope, "workRepository").mockRejectedValue(new Error("Command failed: git rev-parse (timed out)"))
	const ctx = createContext({ cwd, model: createModel("chat", "selected") })
	const api = createExtensionApi()
	createWorkAttributionExtension()(api.api)
	await api.getHandler<InputEvent>("input")({ type: "input", source: "interactive", text: "Add a CSV export" }, ctx)
	const { requestId } = recordProviderRequest(ctx)
	await vi.waitFor(() =>
		expect(readWorkRecords(join(root, "agent")).find((row) => row.requestId === requestId)?.segment).toMatchObject({
			attribution: "session",
			reason: "matching-failed",
		}),
	)
	expect(ctx.ui.notify).not.toHaveBeenCalledWith(expect.stringContaining("git rev-parse"), "warning")
})

it("keeps damaged scope unknown without relabelling earlier requests", async () => {
	vi.mocked(settings.readConfigSetting).mockReturnValue(false)
	const ctx = createContext({ cwd })
	const api = createExtensionApi()
	createWorkAttributionExtension()(api.api)
	const input = api.getHandler<InputEvent>("input")
	await input({ type: "input", source: "rpc", text: "Plan the export" }, ctx)
	const first = recordProviderRequest(ctx)
	const scopePath = join(root, "agent", "work", first.workId, "scope.json")
	setNote(join(root, "agent"), first.workId, "scope", "damaged")
	const original = readWorkRecords(join(root, "agent")).find((row) => row.requestId === first.requestId)

	await input({ type: "input", source: "rpc", text: "Implement the export" }, ctx)
	const next = recordProviderRequest(ctx)
	const records = readWorkRecords(join(root, "agent"))
	expect(next.workId).not.toBe(first.workId)
	expect(records.find((row) => row.requestId === first.requestId)).toEqual(original)
	expect(existsSync(scopePath)).toBe(false)
	expect(records.find((row) => row.requestId === next.requestId)?.scope).toMatchObject({
		account: { apiUrl: endpoint, organizationId: ORG, userId: USER },
		repository: realpathSync(join(cwd, ".git")),
	})
})

it("stays quiet on every prompt when matching is on in a folder without Git", async () => {
	const model = createModel("chat", "selected")
	const ctx = createContext({ cwd: root, model, modelRegistry: createModelRegistry([model]) })
	const api = createExtensionApi()
	createWorkAttributionExtension()(api.api)
	const input = api.getHandler<InputEvent>("input")
	for (const text of ["What does this script do?", "How do I run it?"])
		await input({ type: "input", source: "interactive", text }, ctx)
	expect(ctx.ui.notify).not.toHaveBeenCalled()
})

it("keeps an explicit legacy plan choice unscoped instead of silently replacing it", async () => {
	vi.mocked(settings.readConfigSetting).mockReturnValue(false)
	const saved = savePlanMarkdown({ cwd, name: "legacy", planText: "# Export", workId: WORK })
	const ctx = createContext({ cwd })
	const api = createExtensionApi()
	createWorkAttributionExtension()(api.api)
	await api.getRegisteredCommand("work").handler(saved.path, { ...createCommandContext(), ...ctx })
	await api.getHandler<InputEvent>("input")({ type: "input", source: "rpc", text: "Implement the selected plan" }, ctx)
	const request = recordProviderRequest(ctx)
	expect(request.workId).toBe(WORK)
	expect(readWorkRecords(join(root, "agent")).find((row) => row.requestId === request.requestId)?.scope).toBeNull()
	expect(existsSync(join(root, "agent", "work", WORK, "scope.json"))).toBe(false)
})

it.each([
	"same",
	"repository",
	"organization",
])("checks the %s scope before an explicit /work plan choice", async (variant) => {
	vi.mocked(settings.readConfigSetting).mockReturnValue(false)
	const saved = savePlanMarkdown({ cwd, name: "export", planText: "# Export", workId: WORK })
	writeFileSync(
		join(root, "agent", "work", WORK, "scope.json"),
		JSON.stringify({
			version: 1,
			workId: WORK,
			repository: realpathSync(join(cwd, ".git")),
			account: { apiUrl: endpoint, organizationId: ORG, userId: USER },
		}),
	)
	let implementingCwd = cwd
	if (variant === "repository") {
		implementingCwd = join(root, "other")
		execFileSync("git", ["init", "-q", implementingCwd])
	} else if (variant === "organization") identity = { ...identity, organizationId: CURRENT }
	const ctx = createContext({ cwd: implementingCwd })
	const api = createExtensionApi()
	createWorkAttributionExtension()(api.api)
	await api.getRegisteredCommand("work").handler(saved.path, { ...createCommandContext(), ...ctx })
	const selected = getWorkId(ctx)
	await api.getHandler<InputEvent>("input")({ type: "input", source: "rpc", text: "Implement the selected plan" }, ctx)
	const request = recordProviderRequest(ctx)
	const segment = readWorkRecords(join(root, "agent")).find((row) => row.requestId === request.requestId)?.segment
	if (variant === "same") {
		expect([selected, request.workId]).toEqual([WORK, WORK])
		expect(segment).toMatchObject({ attribution: "explicit", reason: "work-command" })
		expect(ctx.ui.notify).not.toHaveBeenCalledWith(expect.anything(), "warning")
		return
	}
	// The refused choice keeps the current work instead of a choice the next input would silently replace.
	expect(selected).not.toBe(WORK)
	expect(ctx.ui.notify).toHaveBeenCalledExactlyOnceWith(
		`Cannot continue this plan here: its work ${WORK} belongs to another ${variant === "repository" ? "repository" : "account"}. Current work: ${selected}`,
		"warning",
	)
	expect(request.workId).toBe(selected)
	expect(segment).toMatchObject({ attribution: "session", reason: "matching-disabled" })
})

it.each(["organization", "actor", "endpoint"])("does not load another %s's retained task text", async (field) => {
	await rememberWorkIntent(cwd, WORK, "Private task in account A")
	key = randomUUID()
	if (field === "organization") identity = { ...identity, organizationId: CURRENT }
	else if (field === "actor") identity = { ...identity, userId: CURRENT }
	else endpoint = "https://other-account.example/api"
	const loaded = await loadWorkIntents(cwd, CURRENT, "Implement the task", true)
	expect(loaded.input.candidates).toEqual([])
	expect(JSON.stringify(loaded)).not.toContain("Private task in account A")
})

it("retains the same account across credential rotation", async () => {
	await rememberWorkIntent(cwd, WORK, "CSV export")
	key = randomUUID()
	const loaded = await loadWorkIntents(cwd, CURRENT, "Implement CSV export", true)
	expect(loaded.input.candidates).toEqual([{ workId: WORK, summary: "CSV export" }])
})

it("does not stamp today's account onto legacy unscoped text", async () => {
	const path = workIntentPath(WORK)
	mkdirSync(dirname(path), { recursive: true })
	const legacy = JSON.stringify({
		version: 1,
		workId: WORK,
		repository: realpathSync(join(cwd, ".git")),
		summary: "Unscoped old task",
	})
	writeFileSync(path, legacy)
	const loaded = await loadWorkIntents(cwd, CURRENT, "Implement the task", true)
	expect(loaded.input.candidates).toEqual([])
	await rememberWorkIntent(cwd, WORK, "New task on the current account")
	expect(readFileSync(path, "utf8")).toBe(legacy)
})

it("does not retain a matchable intent when authenticated actor identity is unavailable", async () => {
	identity = { organizationId: ORG }
	await rememberWorkIntent(cwd, WORK, "Task without an authenticated owner")
	expect(existsSync(workIntentPath(WORK))).toBe(false)
	const loaded = await loadWorkIntents(cwd, CURRENT, "Implement the task", true)
	expect(loaded.input.candidates).toEqual([])
})

it("does not save an intent under an account that changed during verification", async () => {
	holdNextVerify = true
	const pending = rememberWorkIntent(cwd, WORK, "Private task")
	await vi.waitFor(() => expect(heldVerify).toBeDefined(), { timeout: 100 })
	key = randomUUID()
	heldVerify?.resolve(identity)
	await pending
	expect(existsSync(workIntentPath(WORK))).toBe(false)
})
