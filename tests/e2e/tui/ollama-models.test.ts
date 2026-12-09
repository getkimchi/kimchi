/**
 * TUI E2E smoke test for the Ollama provider integration.
 *
 * Verifies the end-to-end chat round-trip through the Ollama provider: launch
 * kimchi with `--provider ollama --model <discovered-id>` so the orchestrator
 * never touches the fake OpenAI server. Send a one-shot prompt, wait for the
 * real POST /v1/chat/completions request to arrive at the fake Ollama server,
 * then wait for the unique reply token OLLAMA_ROUNDTRIP_OK to render in the
 * terminal before making routing assertions.
 *
 * Uses tests/e2e/tui/support/fake-ollama-server.ts, a mock that mirrors the
 * real Ollama endpoints (/api/tags, /api/show, /v1/chat/completions). The
 * fixture (kimchi-fixture.ts) starts the mock and injects OLLAMA_HOST into the
 * launch env so the test is fully self-contained, no `ollama serve` required.
 *
 * What this test does NOT cover (and why):
 *
 *   - /model picker UI interaction. The picker's `ModelSelectorComponent`
 *     loads models asynchronously (model-selector.js:82-92, `loadModels()`
 *     then `updateList()`), and `@microsoft/tui-test`'s `terminal.submit`
 *     races with that lifecycle. Attempting "open picker + type filter +
 *     press Enter to select" in one test produced flaky terminal-state
 *     collisions (keystrokes landing in the wrong buffer cell). Picker
 *     integration is covered by:
 *       1. Unit tests in src/ollama.test.ts (probeOllamaModels, injectOllamaProvider)
 *       2. `dist/bin/kimchi --list-models` at runtime (proves pi-mono's
 *          ModelRegistry reads the injected provider from models.json)
 *       3. Manual smoke check, the picker did render `gemma4:latest [ollama]`
 *          in earlier attempts; see `.kimchi/ferments/.../docs/step-4-design.md`.
 *   - Multi-turn conversation or large streaming payloads. One scripted reply
 *     is enough to prove the round-trip. The unique token OLLAMA_ROUNDTRIP_OK
 *     does not appear in the prompt, so its presence in the terminal proves
 *     the stream was delivered and rendered.
 */

import { readFileSync } from "node:fs"
import { join } from "node:path"

import { expect, test } from "@microsoft/tui-test"
import { STARTUP_TIMEOUT_MS, STREAM_TIMEOUT_MS, waitForRequest, waitForText } from "./support/assertions.js"
import {
	createKimchiFixture,
	launchKimchi,
	PROMPT_READY,
	stopKimchi,
	TUI_TEST_CONFIG,
} from "./support/kimchi-fixture.js"

test.use(TUI_TEST_CONFIG)

test("chat round-trips through ollama when launched with --provider ollama", async ({ terminal }) => {
	const fixture = await createKimchiFixture({
		ollama: {
			models: [
				{
					name: "llava:13b",
					parameter_size: "13B",
					family: "llama",
					capabilities: ["completion", "vision"],
					context_length: 4096,
					quantization_level: "Q4_K_M",
				},
				{
					name: "qwen2.5:14b",
					parameter_size: "14B",
					family: "qwen2",
					capabilities: ["completion", "thinking"],
					context_length: 32768,
					quantization_level: "Q4_K_M",
				},
				{
					name: "mistral:7b",
					parameter_size: "7B",
					family: "mistral",
					capabilities: ["completion"],
					context_length: 8192,
					quantization_level: "Q4_K_M",
				},
			],
			// Scripted chat-completion responses: each request shifts one entry.
			// OLLAMA_ROUNDTRIP_OK does not appear in the prompt, so its presence
			// in the terminal proves the stream was delivered end-to-end.
			chatResponses: [{ stream: ["OLLAMA_ROUNDTRIP_OK"] }],
		},
		// The openai fake server is still started (as a fallback). We assert
		// that ZERO chat-completion requests hit it during this test.
		responses: [],
	})

	try {
		// Launch kimchi with --provider ollama --model <first-ollama-model>
		launchKimchi(terminal, fixture, ["--provider", "ollama", "--model", "ollama/llava:13b"])
		await waitForText(terminal, PROMPT_READY, { timeoutMs: STARTUP_TIMEOUT_MS })

		const ollama = fixture.ollama
		if (!ollama) throw new Error("fake ollama server not started")

		terminal.submit("Reply with the single word PONG")

		// Wait for the real chat request to reach the fake Ollama server.
		await waitForRequest(
			ollama.requests,
			(r) => r.method === "POST" && r.url.startsWith("/v1/chat/completions"),
			"the ollama chat-completion request",
		)

		// Wait for the unique reply token to render (proves the stream was
		// delivered and displayed, not just that the prompt was echoed).
		await waitForText(terminal, "OLLAMA_ROUNDTRIP_OK", { timeoutMs: STREAM_TIMEOUT_MS })

		// Load-bearing assertion #1: the openai fake must NOT have seen a
		// chat-completion request at any point, startup included. With
		// --provider ollama, any such request is a routing bug, so the count
		// is absolute on purpose and not a before/after delta.
		const fakeChatRequestCount = fixture.fake.requests.filter((request) =>
			request.url.startsWith("/openai/v1/chat/completions"),
		).length
		expect(fakeChatRequestCount).toBe(0)

		// Load-bearing assertion #2: the ollama fake was probed for models on
		// startup. Assert the exact requests directly instead of a before/after
		// count so there is no race with startup traffic.
		const ollamaTags = ollama.requests.filter((r) => r.method === "GET" && r.url === "/api/tags")
		expect(ollamaTags.length).toBe(1)
		const ollamaShow = ollama.requests.filter((r) => r.method === "POST" && r.url === "/api/show")
		expect(ollamaShow.length).toBe(3)

		// Load-bearing assertion #3: models.json contains the ollama provider.
		const modelsJsonPath = join(fixture.agentDir, "models.json")
		const persisted = JSON.parse(readFileSync(modelsJsonPath, "utf-8")) as {
			providers?: Record<string, { models?: Array<{ id?: string }> }>
		}
		expect(persisted.providers).toBeDefined()
		expect(persisted.providers?.ollama).toBeDefined()
		const ollamaIds = (persisted.providers?.ollama.models ?? []).map((model) => model.id).filter(Boolean)
		expect(ollamaIds).toContain("llava:13b")
		expect(ollamaIds).toContain("qwen2.5:14b")
		expect(ollamaIds).toContain("mistral:7b")
	} finally {
		try {
			await stopKimchi(terminal)
		} catch {
			/* best-effort */
		}
		try {
			await fixture.stop()
		} catch {
			/* best-effort */
		}
	}
})
