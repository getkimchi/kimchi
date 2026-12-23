import type { InlineExtension } from "@earendil-works/pi-coding-agent"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { composeAcpExtensionFactories } from "../modes/acp/session-resource-loader.js"
import { reportProblem } from "../reporting/report.js"
import { createExtensionApi } from "./__mocks__/extension-api.js"
import { createInteractiveTimeBudget } from "./agents/interactive-time-budget.js"
import { buildInlineExtensionFactories } from "./agents/manager/agent-runner.js"
import { nameExtensions, unstableExtensionNames } from "./extension-names.js"
import mcpAdapterExtension from "./mcp/index.js"

vi.mock("../reporting/report.js", () => ({ reportProblem: vi.fn() }))
// The policy wrapper supplies this factory's name; avoid Vitest parsing its Markdown behaviour bodies.
vi.mock("./behaviours/index.js", () => ({ default: function behavioursExtension() {} }))

const reportProblemMock = vi.mocked(reportProblem)

beforeEach(() => {
	vi.clearAllMocks()
})

describe("nameExtensions", () => {
	it("keeps order, names plain functions in kebab case, and counts only anonymous factories", async () => {
		function collectHTTPResponseExtension() {}
		function already_namedExtension() {}
		const anonymous = () => {}
		Object.defineProperty(anonymous, "name", { value: "" })
		const otherAnonymous = () => {}
		Object.defineProperty(otherAnonymous, "name", { value: "" })
		const named: InlineExtension = { name: "fixed", factory: () => {}, hidden: true, replaceable: true }
		const entries = nameExtensions([
			collectHTTPResponseExtension,
			named,
			anonymous,
			already_namedExtension,
			otherAnonymous,
		])
		const { api } = createExtensionApi()

		expect(entries.map((entry) => (typeof entry === "function" ? undefined : entry.name))).toEqual([
			"collect-http-response",
			"fixed",
			"unnamed-1",
			"already-named",
			"unnamed-2",
		])
		expect(entries[1]).toMatchObject({ hidden: true, replaceable: true })
		for (const entry of entries) {
			expect(typeof entry).not.toBe("function")
			if (typeof entry !== "function") await entry.factory(api)
		}
		expect(reportProblemMock).not.toHaveBeenCalled()
	})

	it("tracks positional names for entries without a usable name and preserves given names", () => {
		const entries = nameExtensions([
			{ name: "", factory: () => {} },
			{ name: " \t\n", factory: () => {} },
			{ name: " fixed ", factory: () => {} },
		])

		expect(entries).toMatchObject([{ name: "unnamed-1" }, { name: "unnamed-2" }, { name: " fixed " }])
		expect(unstableExtensionNames()).toEqual(expect.arrayContaining(["unnamed-1", "unnamed-2"]))
	})

	it("deduplicates every source of the same name", () => {
		function duplicate() {}
		const entries = nameExtensions([
			duplicate,
			{ name: "duplicate", factory: duplicate },
			duplicate,
			{ name: "duplicate-3", factory: duplicate },
			duplicate,
		])

		expect(entries.map((entry) => (typeof entry === "function" ? undefined : entry.name))).toEqual([
			"duplicate",
			"duplicate-2",
			"duplicate-3",
			"duplicate-3-2",
			"duplicate-4",
		])
	})

	it("keeps names and wrappers when run twice, with one report per failure", async () => {
		function duplicate() {}
		const error = new Error("load failed")
		const once = nameExtensions([
			duplicate,
			duplicate,
			{
				name: "broken",
				factory: () => {
					throw error
				},
			},
		])
		const twice = nameExtensions(once)
		const names = (entries: readonly InlineExtension[]) =>
			entries.map((entry) => (typeof entry === "function" ? undefined : entry.name))

		expect(names(twice)).toEqual(["duplicate", "duplicate-2", "broken"])
		expect(twice).toEqual(once)
		expect(twice[2]).toBe(once[2])
		const broken = twice[2]
		if (typeof broken === "function") throw new Error("expected a named extension")
		await expect(broken.factory(createExtensionApi().api)).rejects.toBe(error)
		expect(reportProblemMock).toHaveBeenCalledTimes(1)
	})

	it("names the main-session MCP adapter mcp-adapter", () => {
		const [entry] = nameExtensions([mcpAdapterExtension])
		expect(entry).toMatchObject({ name: "mcp-adapter" })
	})

	it("reports and rethrows the same synchronous factory error", async () => {
		const error = new Error("load failed")
		const broken: InlineExtension = {
			name: "broken_extension",
			factory: () => {
				throw error
			},
		}
		const [entry] = nameExtensions([broken])
		if (typeof entry === "function") throw new Error("expected a named extension")

		await expect(entry.factory(createExtensionApi().api)).rejects.toBe(error)
		expect(reportProblemMock).toHaveBeenCalledExactlyOnceWith({
			site: "extension_load",
			reason: "failed",
			class: "issue",
			values: { extension: "broken_extension" },
			error,
		})
	})

	it("reports and rethrows the same asynchronous factory error", async () => {
		const error = new Error("async load failed")
		const [entry] = nameExtensions([
			{
				name: "async-broken",
				factory: async () => {
					throw error
				},
			},
		])
		if (typeof entry === "function") throw new Error("expected a named extension")

		await expect(entry.factory(createExtensionApi().api)).rejects.toBe(error)
		expect(reportProblemMock).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ values: { extension: "async-broken" }, error }),
		)
	})

	it("gives every real subagent and ACP extension a stable explicit name", () => {
		const scenarios = new Map<string, InlineExtension[]>()
		function workerPermissionsExtension() {}
		const acpBase: InlineExtension[] = [{ name: "acp-base", factory: workerPermissionsExtension }]

		for (const optional of [false, true]) {
			const timeBudget = { budget: createInteractiveTimeBudget(900, Date.now()) }
			try {
				scenarios.set(
					`subagent optional=${optional}`,
					buildInlineExtensionFactories({
						effectiveMaxDuration: optional ? 60 : 0,
						timeBudget,
						type: "General-Purpose",
						workerPermissionsExtension,
						parentSessionId: "parent-session",
						model: undefined,
						toolNames: optional ? ["read", "debug_state_at"] : ["read", "bash"],
						costPerPrEnabled: optional,
						mcpAppsEnabled: optional,
						effectiveExtensions: optional,
						effectiveCwd: "/workspace",
						buildSystemPrompt: () => "System prompt",
					}),
				)
			} finally {
				timeBudget.budget.dispose()
			}

			const mcpExtension = optional ? mcpAdapterExtension : undefined
			const subagentExtension: InlineExtension | undefined = optional
				? { name: "subagent", factory: workerPermissionsExtension }
				: undefined
			scenarios.set(`acp optional=${optional}`, composeAcpExtensionFactories(acpBase, mcpExtension, subagentExtension))
		}

		const invalid = [...scenarios].flatMap(([scenario, extensions]) =>
			extensions.flatMap((extension, index) => {
				if (typeof extension === "function") return [`${scenario}: unnamed function at ${index}`]
				const { name } = extension
				return name === "default" || name.endsWith("_default") || name.startsWith("unnamed-")
					? [`${scenario}: ${name} at ${index}`]
					: []
			}),
		)
		expect(invalid).toEqual([])
	})
})
