import { spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { expect, it } from "vitest"
import {
	BENCHMARK_ROUTER_ASSIGNMENT_CUSTOM_TYPE,
	BENCHMARK_ROUTER_ASSIGNMENT_ENV,
	ROUTER_ASSIGNMENT_SOURCE_HEADER,
	ROUTER_BYPASS_APPLIED_HEADER,
	ROUTER_BYPASS_RANDOMIZATION_HEADER,
} from "../../src/extensions/auto-model/benchmark-bypass.js"
import {
	type FakeOpenAiServer,
	type FakeResponseScript,
	startFakeOpenAiServer,
} from "../e2e/tui/support/fake-openai-server.js"
import { writeKimchiConfig } from "./print-config.js"

const BINARY_PATH = resolve("dist/bin/kimchi")
const PACKAGE_DIR = resolve("dist/share/kimchi")
const ACKNOWLEDGED = {
	[ROUTER_ASSIGNMENT_SOURCE_HEADER]: "router",
	[ROUTER_BYPASS_APPLIED_HEADER]: "1",
}
const AGENT_CALL = {
	id: "call_auto_child",
	type: "function" as const,
	function: {
		name: "Agent",
		arguments: JSON.stringify({
			prompt: "Return the words child route complete",
			description: "verify child routing",
			subagent_type: "General-Purpose",
			run_in_background: false,
		}),
	},
}

interface RunResult {
	code: number | null
	stdout: string
	stderr: string
	failure: string
}

function runPrint(
	homeDir: string,
	workDir: string,
	sessionPath: string,
	extraEnv: Record<string, string>,
): Promise<RunResult> {
	return new Promise((resolvePromise) => {
		const child = spawn(
			BINARY_PATH,
			["--print", "--provider", "kimchi-dev", "--model", "auto", "--session", sessionPath, "benchmark routing"],
			{
				cwd: workDir,
				env: {
					PATH: process.env.PATH ?? "",
					HOME: homeDir,
					PI_PACKAGE_DIR: PACKAGE_DIR,
					KIMCHI_API_KEY: "fake",
					KIMCHI_PERMISSIONS: "yolo",
					KIMCHI_TELEMETRY_ENABLED: "0",
					KIMCHI_NO_UPDATE_CHECK: "1",
					KIMCHI_E2E_DISABLE_BUILTIN_GATEWAY: "1",
					...extraEnv,
				},
			},
		)
		let stdout = ""
		let stderr = ""
		child.stdin.end()
		child.stdout.setEncoding("utf-8").on("data", (chunk) => (stdout += chunk))
		child.stderr.setEncoding("utf-8").on("data", (chunk) => (stderr += chunk))
		const timeout = setTimeout(() => child.kill("SIGKILL"), 55_000)
		child.once("exit", (code) => {
			clearTimeout(timeout)
			resolvePromise({
				code,
				stdout,
				stderr,
				failure: `code=${code}\nstdout=${stdout}\nstderr=${stderr}`,
			})
		})
	})
}

function routeAutoToFake(homeDir: string): void {
	const modelsPath = join(homeDir, ".config", "kimchi", "harness", "models.json")
	const models = JSON.parse(readFileSync(modelsPath, "utf8")) as { providers: Record<string, unknown> }
	models.providers = { "kimchi-dev": models.providers.fake }
	writeFileSync(modelsPath, JSON.stringify(models))
}

function readSessionEntries(sessionsDir: string): Record<string, unknown>[] {
	if (!existsSync(sessionsDir)) return []
	const entries: Record<string, unknown>[] = []
	for (const item of readdirSync(sessionsDir, { withFileTypes: true })) {
		const path = join(sessionsDir, item.name)
		if (item.isDirectory()) entries.push(...readSessionEntries(path))
		else if (item.name.endsWith(".jsonl")) {
			entries.push(
				...readFileSync(path, "utf8")
					.trim()
					.split("\n")
					.filter(Boolean)
					.map((line) => JSON.parse(line) as Record<string, unknown>),
			)
		}
	}
	return entries
}

async function withFixture(
	responses: FakeResponseScript[],
	env: Record<string, string>,
	check: (evidence: { fake: FakeOpenAiServer; result: RunResult; entries: Record<string, unknown>[] }) => void,
) {
	const tempRoot = mkdtempSync(join(tmpdir(), "kimchi-benchmark-bypass-"))
	const fake = await startFakeOpenAiServer({
		models: [
			{ slug: "auto", displayName: "Auto", provider: "ai-enabler", contextWindow: 128_000, maxTokens: 8_192 },
			{
				slug: "routed",
				displayName: "Routed",
				provider: "ai-enabler",
				contextWindow: 128_000,
				maxTokens: 8_192,
			},
		],
		responses,
	})
	try {
		const homeDir = join(tempRoot, "home")
		const workDir = join(tempRoot, "work")
		const sessionPath = join(tempRoot, "sessions", "main.jsonl")
		mkdirSync(homeDir, { recursive: true })
		mkdirSync(workDir, { recursive: true })
		writeKimchiConfig(homeDir, fake.baseUrl)
		const settingsPath = join(homeDir, ".config", "kimchi", "harness", "settings.json")
		const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as { retry: Record<string, unknown> }
		// Opted-in Auto must override this deliberately unsafe provider retry
		// budget; otherwise the intermediate 500 response is invisible to hooks.
		settings.retry.provider = { maxRetries: 1, maxRetryDelayMs: 10 }
		writeFileSync(settingsPath, JSON.stringify(settings))
		routeAutoToFake(homeDir)
		const result = await runPrint(homeDir, workDir, sessionPath, {
			KIMCHI_REMOTE_ENDPOINT: fake.baseUrl,
			...env,
		})
		result.failure += `\nrequests=${JSON.stringify(fake.requests.map((request) => ({ method: request.method, url: request.url })))}`
		await check({ fake, result, entries: readSessionEntries(join(tempRoot, "sessions")) })
	} finally {
		await fake.stop()
		rmSync(tempRoot, { recursive: true, force: true })
	}
}

it("audits the real Auto main, retry, and subagent requests without changing response attribution", {
	timeout: 70_000,
}, async () => {
	await withFixture(
		[
			{ status: 500, body: { error: "retry once" }, headers: ACKNOWLEDGED },
			{ toolCalls: [AGENT_CALL], responseModel: "routed", headers: ACKNOWLEDGED },
			{ stream: ["Parent finished."], responseModel: "routed", headers: ACKNOWLEDGED },
			{ stream: ["Child route complete."], responseModel: "routed", headers: ACKNOWLEDGED, forSubagent: true },
		],
		{ [BENCHMARK_ROUTER_ASSIGNMENT_ENV]: "1" },
		({ fake, result, entries }) => {
			expect(result.code, result.failure).toBe(0)
			const requests = fake.requests.filter((request) => request.url.startsWith("/openai/v1/chat/completions"))
			expect(requests.length).toBeGreaterThanOrEqual(4)
			for (const request of requests) {
				expect(request.headers[ROUTER_BYPASS_RANDOMIZATION_HEADER.toLowerCase()]).toBe("1")
				expect((request.body as { model?: string }).model).toBe("auto")
			}
			const audits = entries.filter(
				(entry) => entry.type === "custom" && entry.customType === BENCHMARK_ROUTER_ASSIGNMENT_CUSTOM_TYPE,
			)
			expect(audits).toHaveLength(requests.length)
			expect(audits.map((entry) => (entry.data as { source?: string }).source).sort()).toEqual([
				"router",
				"router",
				"router",
				"unknown",
			])
			expect(audits.filter((entry) => (entry.data as { bypassApplied?: boolean }).bypassApplied)).toHaveLength(3)
			expect(audits.find((entry) => (entry.data as { source?: string }).source === "unknown")?.data).toEqual({
				version: 1,
				requestedModel: "auto",
				source: "unknown",
				bypassApplied: false,
			})
			const assistants = entries.filter(
				(entry) => entry.type === "message" && (entry.message as { role?: string }).role === "assistant",
			)
			expect(assistants.some((entry) => (entry.message as { responseModel?: string }).responseModel === "routed")).toBe(
				true,
			)
		},
	)
})

it("emits neither the request header nor audit entries when the benchmark opt-in is absent", {
	timeout: 25_000,
}, async () => {
	await withFixture(
		[{ stream: ["Ordinary Auto reply."], responseModel: "routed", headers: ACKNOWLEDGED }],
		{},
		({ fake, result, entries }) => {
			expect(result.code, result.failure).toBe(0)
			const requests = fake.requests.filter((request) => request.url.startsWith("/openai/v1/chat/completions"))
			expect(requests.length).toBeGreaterThan(0)
			expect(requests.every((request) => !(ROUTER_BYPASS_RANDOMIZATION_HEADER.toLowerCase() in request.headers))).toBe(
				true,
			)
			expect(entries.some((entry) => entry.customType === BENCHMARK_ROUTER_ASSIGNMENT_CUSTOM_TYPE)).toBe(false)
		},
	)
})
