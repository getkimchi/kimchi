import { expect, test } from "@microsoft/tui-test"
import type { Terminal } from "@microsoft/tui-test/lib/terminal/term.js"
import { INPUT_TIMEOUT_MS, STARTUP_TIMEOUT_MS, viewText, waitForText } from "./support/assertions.js"
import {
	type FakeRemoteWorkspace,
	type ProbeAuthenticationStep,
	startFakeRemoteWorkspace,
} from "./support/fake-remote-workspace.js"
import { type FakeSsh, installFakeSsh } from "./support/fake-ssh.js"
import { runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"

test.use(TUI_TEST_CONFIG)

const PANEL_HINT = "n: new session"
const WORKSPACE = { id: "ws-slow", description: "slow-box", status: "ACTIVE" as const }

async function waitUntil(check: () => boolean, description: string, timeoutMs = INPUT_TIMEOUT_MS): Promise<void> {
	const startedAt = Date.now()
	while (!check()) {
		if (Date.now() - startedAt >= timeoutMs) throw new Error(`Timed out waiting for ${description}`)
		await new Promise((resolve) => setTimeout(resolve, 50))
	}
}

async function openPanel(terminal: Terminal): Promise<void> {
	terminal.submit("/remote-workspaces")
	await waitForText(terminal, PANEL_HINT, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
}

async function waitForProbeStart(fake: FakeRemoteWorkspace, step: ProbeAuthenticationStep, round = 1): Promise<void> {
	await waitUntil(
		() => fake.probeEvents.some((event) => event.step === step && event.round === round && event.event === "start"),
		`${step} start in probe round ${round}`,
		STARTUP_TIMEOUT_MS,
	)
}

function installSsh(homeDir: string, listDelayMs = 0): FakeSsh {
	return installFakeSsh(homeDir, {
		tmux: "tmux 3.4",
		sessions: [{ name: "proj-abc123" }],
		listDelayMs,
	})
}

async function renderedCountStyle(
	terminal: Terminal,
	count: "…" | "?",
): Promise<{ dim: boolean; palette?: number; rgb?: string }> {
	const row = terminal
		.getViewableBuffer()
		.map((cells) => cells.join(""))
		.find((text) => text.includes("slow-box") && text.includes(count))
	const needle = count === "…" ? /slow-box ›\s+…/.exec(row ?? "")?.[0] : /slow-box\s+\?/.exec(row ?? "")?.[0]
	if (!needle) throw new Error(`No workspace row with ${count} count`)
	const cells = await terminal.getByText(needle, { full: false }).resolve(INPUT_TIMEOUT_MS)
	const cell = cells?.find((candidate) => candidate.termCell?.getChars() === count)?.termCell
	if (!cell) throw new Error(`No rendered ${count} count cell`)
	return {
		dim: Boolean(cell.isDim()),
		palette: cell.isFgPalette() ? cell.getFgColor() : undefined,
		rgb: cell.isFgRGB() ? `#${cell.getFgColor().toString(16).padStart(6, "0").toUpperCase()}` : undefined,
	}
}

for (const step of ["verify", "get", "exchange"] as const) {
	test(`closing the panel during probe ${step} aborts it and starts no later step`, async ({ terminal }) => {
		const fake = await startFakeRemoteWorkspace({ workspaces: [WORKSPACE], probeAuth: { holdAt: step } })
		let ssh: FakeSsh | undefined
		try {
			await runKimchiSession(
				terminal,
				{
					artifactName: `remote-workspace-probe-close-${step}`,
					responses: [],
					seedHome: (homeDir) => {
						ssh = installSsh(homeDir)
						return { env: { KIMCHI_REMOTE_ENDPOINT: fake.baseUrl, ...ssh.env } }
					},
				},
				async (_fixture, trace) => {
					await openPanel(terminal)
					await waitForText(terminal, /slow-box ›\s+…/, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
					await waitForProbeStart(fake, step)
					terminal.keyEscape()
					await waitForText(terminal, (text) => !text.includes(PANEL_HINT), {
						timeoutMs: INPUT_TIMEOUT_MS,
						full: false,
					})
					await waitUntil(
						() => fake.probeEvents.some((event) => event.step === step && event.event === "aborted"),
						`${step} client disconnect`,
					)
					// Allow an incorrectly continued authentication chain enough time to reach its next request.
					await new Promise((resolve) => setTimeout(resolve, 400))
					const steps = fake.probeEvents.filter((event) => event.event === "start").map((event) => event.step)
					const before = ["verify", "get", "exchange"].slice(0, ["verify", "get", "exchange"].indexOf(step) + 1)
					expect(steps).toEqual(before)
					expect(ssh?.read().log).toEqual([])
					const closedView = viewText(terminal)
					expect(closedView).not.toContain("Could not reach this workspace")
					expect(closedView).not.toContain("Could not list saved chats")
					expect(closedView).not.toContain("The operation was aborted")
					trace.step(`Esc aborted ${step}; no later authentication or ssh step and no closure notice`)
				},
			)
		} finally {
			await fake.close()
		}
	})
}

test("authentication consumes the same 8-second probe budget as ssh, preserving dim and red counts", async ({
	terminal,
}) => {
	const fake = await startFakeRemoteWorkspace({
		workspaces: [WORKSPACE],
		probeAuth: { delays: { verify: 4_000 } },
	})
	let ssh: FakeSsh | undefined
	try {
		await runKimchiSession(
			terminal,
			{
				artifactName: "remote-workspace-probe-shared-budget",
				responses: [],
				seedHome: (homeDir) => {
					ssh = installSsh(homeDir, 30_000)
					return { env: { KIMCHI_REMOTE_ENDPOINT: fake.baseUrl, ...ssh.env } }
				},
			},
			async (_fixture, trace) => {
				await openPanel(terminal)
				await waitForText(terminal, /slow-box ›\s+…/, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				await waitForProbeStart(fake, "verify")
				const verifyStart = fake.probeEvents.find((event) => event.step === "verify" && event.event === "start")?.at
				expect(verifyStart).toBeDefined()
				const pendingStyle = await renderedCountStyle(terminal, "…")
				expect(pendingStyle.dim).toBe(true)
				trace.step(`the pending count is dim: ${JSON.stringify(pendingStyle)}`)

				await waitForText(terminal, /slow-box\s+\?/, { timeoutMs: 10_000, full: false })
				const renderedAt = Date.now()
				const exchangeResponse = fake.probeEvents.find(
					(event) => event.step === "exchange" && event.event === "response",
				)?.at
				expect(exchangeResponse).toBeDefined()
				const elapsed = renderedAt - (verifyStart ?? renderedAt)
				const sshWindow = renderedAt - (exchangeResponse ?? renderedAt)
				expect(elapsed).toBeGreaterThanOrEqual(7_800)
				expect(elapsed).toBeLessThan(10_000)
				expect(sshWindow).toBeLessThan(5_500)
				expect(ssh?.read().log.filter((command) => command.includes(" list-sessions "))).toHaveLength(1)
				const failedStyle = await renderedCountStyle(terminal, "?")
				expect(failedStyle.palette).toBe(1)
				trace.step(
					`timeout appeared after ${elapsed}ms total and ${sshWindow}ms after authentication; ? style is ${JSON.stringify(failedStyle)}`,
				)
			},
		)
	} finally {
		await fake.close()
	}
})

test("closing the panel also aborts saved-chat authentication without another request or ssh command", async ({
	terminal,
}) => {
	const fake = await startFakeRemoteWorkspace({
		workspaces: [WORKSPACE],
		probeAuth: { round: 2, holdAt: "verify" },
	})
	let ssh: FakeSsh | undefined
	try {
		await runKimchiSession(
			terminal,
			{
				artifactName: "remote-workspace-chat-probe-close",
				responses: [],
				seedHome: (homeDir) => {
					ssh = installSsh(homeDir)
					return { env: { KIMCHI_REMOTE_ENDPOINT: fake.baseUrl, ...ssh.env } }
				},
			},
			async (_fixture, trace) => {
				await openPanel(terminal)
				await waitForText(terminal, /slow-box ›\s+1\s+Active/, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				await waitForProbeStart(fake, "verify", 2)
				expect(ssh?.read().log).toHaveLength(1)
				terminal.keyEscape()
				await waitForText(terminal, (text) => !text.includes(PANEL_HINT), {
					timeoutMs: INPUT_TIMEOUT_MS,
					full: false,
				})
				await waitUntil(
					() => fake.probeEvents.some((event) => event.round === 2 && event.event === "aborted"),
					"saved-chat verify client disconnect",
				)
				await new Promise((resolve) => setTimeout(resolve, 400))
				expect(fake.probeEvents.filter((event) => event.round === 2 && event.event === "start")).toEqual([
					expect.objectContaining({ step: "verify" }),
				])
				expect(ssh?.read().log).toHaveLength(1)
				expect(viewText(terminal)).not.toContain("The operation was aborted")
				trace.step("the saved-chat verify disconnected on Esc; no get/exchange, exec or converse followed")
			},
		)
	} finally {
		await fake.close()
	}
})

test("an open saved-chat preload is not cut off by the 8-second running-probe deadline", async ({ terminal }) => {
	const fake = await startFakeRemoteWorkspace({
		workspaces: [WORKSPACE],
		probeAuth: { round: 2, delays: { verify: 9_000 } },
	})
	let ssh: FakeSsh | undefined
	try {
		await runKimchiSession(
			terminal,
			{
				artifactName: "remote-workspace-chat-no-deadline",
				responses: [],
				seedHome: (homeDir) => {
					ssh = installFakeSsh(homeDir, {
						tmux: "tmux 3.4",
						sessions: [{ name: "proj-abc123" }],
						chats: [{ id: "01a263ff-b912-72d9-a558-a5bdb1047e9a", title: "Nine second saved chat" }],
					})
					return { env: { KIMCHI_REMOTE_ENDPOINT: fake.baseUrl, ...ssh.env } }
				},
			},
			async (_fixture, trace) => {
				await openPanel(terminal)
				await waitForText(terminal, /slow-box ›\s+1\s+Active/, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				await waitForProbeStart(fake, "verify", 2)
				const chatAuthStart = fake.probeEvents.find(
					(event) => event.round === 2 && event.step === "verify" && event.event === "start",
				)?.at
				expect(chatAuthStart).toBeDefined()
				terminal.keyRight()
				await waitForText(terminal, "Loading sessions…", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				await waitForText(terminal, "Nine second saved chat", { timeoutMs: 15_000, full: false })
				const elapsed = Date.now() - (chatAuthStart ?? Date.now())
				expect(elapsed).toBeGreaterThanOrEqual(8_900)
				expect(elapsed).toBeLessThan(12_000)
				expect(viewText(terminal)).toContain("Saved")
				expect(viewText(terminal)).not.toContain("Could not list saved chats")
				trace.step(`the still-open chat preload completed after ${elapsed}ms and showed its saved row`)
			},
		)
	} finally {
		await fake.close()
	}
})

test("the no-signal create wizard still lists dependencies and creates a workspace", async ({ terminal }) => {
	const fake = await startFakeRemoteWorkspace({
		workspaces: [],
		templates: [{ id: "t-default", name: "node", description: "Node runtime" }],
	})
	try {
		await runKimchiSession(
			terminal,
			{
				artifactName: "remote-workspace-probe-create-regression",
				responses: [],
				seedHome: () => ({ env: { KIMCHI_REMOTE_ENDPOINT: fake.baseUrl } }),
			},
			async (_fixture, trace) => {
				terminal.submit("/remote-workspaces")
				await waitForText(terminal, "Create your first workspace", { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				terminal.submit("")
				await waitForText(terminal, "Node runtime", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				terminal.submit("")
				await waitForText(terminal, "Your organization has no OAuth apps yet", {
					timeoutMs: INPUT_TIMEOUT_MS,
					full: false,
				})
				terminal.submit("")
				await waitForText(terminal, "You have no credentials yet.", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				terminal.submit("")
				await waitForText(terminal, "Press Enter to create workspace", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				terminal.submit("")
				await waitForText(terminal, "is ready", { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				expect(fake.calls.filter((call) => call.method === "PUT")).toHaveLength(1)
				expect(fake.calls.some((call) => call.path.includes("/workspace-templates"))).toBe(true)
				trace.step("the unchanged no-signal create path completed and loaded templates")
			},
		)
	} finally {
		await fake.close()
	}
})
