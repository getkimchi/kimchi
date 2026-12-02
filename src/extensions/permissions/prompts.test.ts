import { stripTerminalSequences } from "@earendil-works/pi-tui"
import { describe, expect, it, vi } from "vitest"
import { ERROR_FG, ORANGE_FG, RST_FG, SUCCESS_FG } from "../../ansi.js"
import { createContext } from "../__mocks__/context.js"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import { testTheme } from "../__mocks__/theme.js"
import { installVaultLifecycle, resetTokenVaults, tokenFor, vaultForSession } from "../pii-redaction/vault.js"
import { __setWorkingAnimatorForTest } from "../ui.js"
import {
	buildPermissionChoices,
	formatRiskBadge,
	mirrorApprovalInput,
	promptForApproval,
	promptForCompoundApproval,
	truncate,
} from "./prompts.js"

describe("mirrorApprovalInput (prompt mirrors execution)", () => {
	async function liveVault(sessionId: string, original: string): Promise<string> {
		const { api, emit } = createExtensionApi()
		installVaultLifecycle(api as never, () => true)
		await emit("session_start", {}, createContext({ sessionManager: { getSessionId: () => sessionId } }))
		const vault = vaultForSession(sessionId)
		if (!vault) throw new Error("vault missing")
		return tokenFor(vault, "EMAIL_ADDRESS", original)
	}

	it("edit/write inputs substitute vault tokens (the original is what the approval writes)", async () => {
		resetTokenVaults()
		const original = "[EMAIL_ADDRESS_51]"
		const token = await liveVault("approval-edit", original)
		expect(mirrorApprovalInput("edit", { path: "c.txt", oldText: token, newText: token }, "approval-edit")).toEqual({
			path: "c.txt",
			oldText: original,
			newText: original,
		})
		expect(mirrorApprovalInput("write", { path: "c.txt", content: token }, "approval-edit")).toEqual({
			path: "c.txt",
			content: original,
		})
	})

	it("byte-faithful tools stay tokenized even with a live vault; dead vault passes through", async () => {
		resetTokenVaults()
		const original = "[EMAIL_ADDRESS_50]"
		const token = await liveVault("approval-bash", original)
		expect(mirrorApprovalInput("bash", { command: `mail ${token}` }, "approval-bash")).toEqual({
			command: `mail ${token}`,
		})
		// No vault for this id (markers mode, post-restart): untransformed.
		expect(mirrorApprovalInput("edit", { oldText: token }, "dead")).toEqual({ oldText: token })
		expect(mirrorApprovalInput("edit", { oldText: token }, undefined)).toEqual({ oldText: token })
	})
})

describe("truncate helper", () => {
	it("returns original string if under max length", () => {
		expect(truncate("short", 10)).toBe("short")
	})

	it("truncates strings exceeding max length", () => {
		expect(truncate("hello world", 5)).toBe("hell…")
	})

	it("handles exact length strings", () => {
		expect(truncate("hello", 5)).toBe("hello")
	})
})

describe("promptForApproval — withWorkingHidden", () => {
	function fakeCtx() {
		return {
			hasUI: true,
			ui: {
				select: vi.fn(async () => "Yes — just this call"),
				input: vi.fn(),
				setWorkingVisible: vi.fn(),
				theme: { fg: (_c: string, s: string) => s, bold: (s: string) => s },
			},
			// biome-ignore lint/suspicious/noExplicitAny: minimal stub for test
		} as any
	}

	it("hides working indicator before select and shows it after", async () => {
		const ctx = fakeCtx()
		await promptForApproval({ toolName: "bash", input: { command: "echo hello" }, ctx })

		expect(ctx.ui.setWorkingVisible).toHaveBeenNthCalledWith(1, false)
		expect(ctx.ui.setWorkingVisible).toHaveBeenNthCalledWith(2, true)
		// Should be called exactly twice: hide before, show after
		expect(ctx.ui.setWorkingVisible).toHaveBeenCalledTimes(2)
	})

	it("shows working indicator even if select throws", async () => {
		const ctx = fakeCtx()
		ctx.ui.select = vi.fn(async () => {
			throw new Error("select failed")
		})
		await expect(promptForApproval({ toolName: "bash", input: { command: "echo hello" }, ctx })).rejects.toThrow(
			"select failed",
		)

		expect(ctx.ui.setWorkingVisible).toHaveBeenNthCalledWith(1, false)
		expect(ctx.ui.setWorkingVisible).toHaveBeenNthCalledWith(2, true)
	})

	it("names the subagent and task whose escalated call is being approved", async () => {
		const ctx = fakeCtx()
		await promptForApproval({
			toolName: "bash",
			input: { command: "echo hello" },
			ctx,
			subtitle: "the classifier copy",
			origin: { persona: "Explore", agentId: "agent-1", description: "inspect the tree" },
		})
		const rendered = String(ctx.ui.select.mock.calls[0]?.[0])
		expect(rendered.startsWith("Subagent Explore — inspect the tree wants to run:")).toBe(true)
		expect(rendered).toContain("the classifier copy")
	})

	it("omits the subagent line for the session's own prompts", async () => {
		const ctx = fakeCtx()
		await promptForApproval({ toolName: "bash", input: { command: "echo hello" }, ctx })
		expect(String(ctx.ui.select.mock.calls[0]?.[0])).not.toContain("Subagent")
	})

	it("settles without the selector when another dialog takes its place", async () => {
		// The selector does not resolve by itself. The prompt must still return,
		// and must not hold the working animation paused or touch the indicator
		// that now belongs to the other dialog.
		const ctx = fakeCtx()
		ctx.ui.select = vi.fn(() => new Promise<string | undefined>(() => {}))
		const controller = { pause: vi.fn(), resume: vi.fn(), stop: vi.fn() }
		__setWorkingAnimatorForTest(controller)
		let withdraw: (() => void) | undefined
		const stopWatching = vi.fn()
		try {
			const pending = promptForApproval({
				toolName: "bash",
				input: { command: "echo hello" },
				ctx,
				onForeignDialog: (onWithdraw) => {
					withdraw = onWithdraw
					return stopWatching
				},
			})
			await vi.waitFor(() => expect(ctx.ui.select).toHaveBeenCalledOnce())
			withdraw?.()

			expect(await pending).toEqual({ kind: "aborted" })
			// Pi keeps a covered selector in its dialog stack until it is closed.
			expect(ctx.ui.select.mock.calls[0]?.[2]?.signal?.aborted).toBe(true)
			expect(controller.pause).toHaveBeenCalledTimes(1)
			expect(controller.resume).toHaveBeenCalledTimes(1)
			expect(ctx.ui.setWorkingVisible).toHaveBeenCalledTimes(1)
			expect(ctx.ui.setWorkingVisible).toHaveBeenCalledWith(false)
			expect(stopWatching).toHaveBeenCalledOnce()
		} finally {
			__setWorkingAnimatorForTest(undefined)
		}
	})

	it("hides working indicator before feedback input and shows it after", async () => {
		const ctx = fakeCtx()
		ctx.ui.select = vi.fn(async () => "No — tell the assistant what to do differently")
		ctx.ui.input = vi.fn(async () => "Changed my mind")

		const result = await promptForApproval({ toolName: "bash", input: { command: "echo hello" }, ctx })

		expect(result).toEqual({ kind: "deny-with-feedback", feedback: "Changed my mind" })
		expect(ctx.ui.setWorkingVisible).toHaveBeenNthCalledWith(1, false)
		expect(ctx.ui.setWorkingVisible).toHaveBeenNthCalledWith(2, true)
		expect(ctx.ui.setWorkingVisible).toHaveBeenNthCalledWith(3, false)
		expect(ctx.ui.setWorkingVisible).toHaveBeenNthCalledWith(4, true)
	})

	// After "No" the decision is made. The text box is still watched: a dialog
	// that takes its place would otherwise leave the prompt pending for good.
	describe("feedback text box of a watched prompt", () => {
		const DENY = "No — tell the assistant what to do differently"

		function watch() {
			const phases: string[] = []
			const withdraw: Record<string, () => void> = {}
			const stops = { selector: vi.fn(), feedback: vi.fn() }
			const onForeignDialog = (onWithdraw: () => void, phase: "selector" | "feedback") => {
				phases.push(phase)
				withdraw[phase] = onWithdraw
				return stops[phase]
			}
			return { phases, withdraw, stops, onForeignDialog }
		}

		it("settles as a plain denial when another dialog takes its place", async () => {
			const ctx = fakeCtx()
			ctx.ui.select = vi.fn(async () => DENY)
			// Settles only through the withdrawal, not by itself.
			ctx.ui.input = vi.fn(() => new Promise<string | undefined>(() => {}))
			const controller = { pause: vi.fn(), resume: vi.fn(), stop: vi.fn() }
			__setWorkingAnimatorForTest(controller)
			const request = new AbortController()
			const watcher = watch()
			try {
				const pending = promptForApproval({
					toolName: "bash",
					input: { command: "echo hello" },
					ctx,
					signal: request.signal,
					onForeignDialog: watcher.onForeignDialog,
				})
				await vi.waitFor(() => expect(ctx.ui.input).toHaveBeenCalledOnce())
				expect(watcher.phases).toEqual(["selector", "feedback"])
				expect(watcher.stops.selector).toHaveBeenCalledOnce()
				watcher.withdraw.feedback?.()

				expect(await pending).toEqual({ kind: "deny" })
				expect(watcher.stops.feedback).toHaveBeenCalledOnce()
				// The animation pause is released; the indicator stays hidden for
				// the dialog that took over.
				expect(controller.pause).toHaveBeenCalledTimes(2)
				expect(controller.resume).toHaveBeenCalledTimes(2)
				expect(ctx.ui.setWorkingVisible).toHaveBeenLastCalledWith(false)

				// Pi keeps a covered text box in its dialog stack until it is closed.
				expect(ctx.ui.input.mock.calls[0]?.[2]?.signal?.aborted).toBe(true)
				// Closing the box leaves the request itself alone.
				expect(request.signal.aborted).toBe(false)
			} finally {
				__setWorkingAnimatorForTest(undefined)
			}
		})

		it("is skipped when another dialog is already open", async () => {
			const ctx = fakeCtx()
			ctx.ui.select = vi.fn(async () => DENY)
			const result = await promptForApproval({
				toolName: "bash",
				input: { command: "echo hello" },
				ctx,
				onForeignDialog: (onWithdraw, phase) => {
					if (phase === "feedback") onWithdraw()
					return () => {}
				},
			})
			expect(result).toEqual({ kind: "deny" })
			expect(ctx.ui.input).not.toHaveBeenCalled()
		})

		it("still follows an abort of the request while it is on screen", async () => {
			const ctx = fakeCtx()
			ctx.ui.select = vi.fn(async () => DENY)
			ctx.ui.input = vi.fn(
				(_title: string, _placeholder: string | undefined, opts?: { signal?: AbortSignal }) =>
					new Promise<string | undefined>((resolve) => {
						opts?.signal?.addEventListener("abort", () => resolve(undefined), { once: true })
					}),
			)
			const request = new AbortController()
			const watcher = watch()
			const pending = promptForApproval({
				toolName: "bash",
				input: { command: "echo hello" },
				ctx,
				signal: request.signal,
				onForeignDialog: watcher.onForeignDialog,
			})
			await vi.waitFor(() => expect(ctx.ui.input).toHaveBeenCalledOnce())
			request.abort()

			// The "No" was already chosen: an abort does not turn it into "aborted".
			expect(await pending).toEqual({ kind: "deny" })
			expect(ctx.ui.input.mock.calls[0]?.[2]?.signal?.aborted).toBe(true)
			expect(watcher.stops.feedback).toHaveBeenCalledOnce()
		})

		it.each([
			{ name: "returns the text that was submitted", typed: "use the config dir", expected: "deny-with-feedback" },
			{ name: "returns a plain denial on Esc", typed: undefined, expected: "deny" },
		])("$name", async ({ typed, expected }) => {
			const ctx = fakeCtx()
			ctx.ui.select = vi.fn(async () => DENY)
			ctx.ui.input = vi.fn(async () => typed)
			const watcher = watch()
			const result = await promptForApproval({
				toolName: "bash",
				input: { command: "echo hello" },
				ctx,
				onForeignDialog: watcher.onForeignDialog,
			})
			expect(result.kind).toBe(expected)
			if (typed) expect(result).toEqual({ kind: "deny-with-feedback", feedback: typed })
			expect(watcher.stops.feedback).toHaveBeenCalledOnce()
			expect(ctx.ui.setWorkingVisible).toHaveBeenLastCalledWith(true)
		})
	})
})

describe("formatRiskBadge", () => {
	it("formats low risk with success (green) color", () => {
		const result = formatRiskBadge("low")
		expect(result).toContain("low risk")
		expect(result).toContain(SUCCESS_FG)
		expect(result).toContain(RST_FG)
	})

	it("formats medium risk with orange color", () => {
		const result = formatRiskBadge("medium")
		expect(result).toContain("medium risk")
		expect(result).toContain(ORANGE_FG)
		expect(result).toContain(RST_FG)
	})

	it("formats high risk with error (red) color", () => {
		const result = formatRiskBadge("high")
		expect(result).toContain("high risk")
		expect(result).toContain(ERROR_FG)
		expect(result).toContain(RST_FG)
	})
})

describe("promptForCompoundApproval", () => {
	function fakeCtx(selectValue: string) {
		return createContext({
			ui: { select: vi.fn(async () => selectValue), input: vi.fn(async () => "be more careful"), theme: testTheme },
		})
	}
	const command = "git status; ls -la"

	it("returns deny without a UI", async () => {
		const ctx = createContext({ hasUI: false })
		expect(await promptForCompoundApproval({ toolName: "bash", command, ctx })).toEqual({ kind: "deny" })
	})
	it("allows once without storing unnecessary rules for read-only commands", async () => {
		const ctx = fakeCtx("Run all (once)")
		expect(await promptForCompoundApproval({ toolName: "bash", command, ctx })).toEqual({
			kind: "allow-all-once",
		})
		expect(vi.mocked(ctx.ui.select).mock.calls[0][1].join("\n")).not.toContain("Allow all for")
	})
	it.each([
		"cd /tmp; touch example; cat server.log | sh",
		'for tick in 1 2; do for row in 1 2; do printf "tick %02d | row %d | live output\\n" "$tick" "$row"; done; sleep 1; done; printf "DEMO COMPLETE\\n"',
	])("shows the original unsupported script and offers approval once: %s", async (command) => {
		const ctx = fakeCtx("Run all (once)")
		expect(await promptForCompoundApproval({ toolName: "bash", command, ctx })).toEqual({
			kind: "allow-all-once",
		})
		const [title, choices] = vi.mocked(ctx.ui.select).mock.calls[0]
		expect(stripTerminalSequences(title).replace(/\s/g, "")).toContain(command.replace(/\s/g, ""))
		expect(title).toContain("needs approval each time")
		expect(choices).toEqual(["1. Run all (once)", "2. No — tell the assistant what to do differently"])
		expect(ctx.ui.notify).not.toHaveBeenCalled()
		vi.mocked(ctx.ui.select).mockResolvedValue("Allow all for this session")
		expect(await promptForCompoundApproval({ toolName: "bash", command, ctx })).toEqual({ kind: "deny" })
	})

	it("stores every head scope and does not warn when piped stages are whitelisted output filters", async () => {
		// `2>&1 | tail -40` is the classic LLM output-bound wrapper: tail is a
		// pure read-only filter, so ALL segments are scopeable — remember stores
		// the head's narrow scope and never warns.
		const ctx = fakeCtx("Allow all for this session")
		const result = await promptForCompoundApproval({
			toolName: "bash",
			command: "cd /tmp; npm install 2>&1 | tail -40",
			ctx,
		})

		expect(result).toEqual({
			kind: "allow-all-remember",
			rules: [{ toolName: "bash", content: "npm install:*", behavior: "allow", source: "session" }],
		})
		expect(ctx.ui.notify).not.toHaveBeenCalled()
	})

	it("returns deny-with-feedback when user selects deny and provides feedback", async () => {
		const ctx = fakeCtx("No — tell the assistant what to do differently")
		const result = await promptForCompoundApproval({ toolName: "bash", command, ctx })
		expect(result).toEqual({ kind: "deny-with-feedback", feedback: "be more careful" })
	})

	it("returns deny when user selects deny but provides no feedback", async () => {
		const ctx = fakeCtx("No — tell the assistant what to do differently")
		ctx.ui.input = vi.fn(async () => "")
		const result = await promptForCompoundApproval({ toolName: "bash", command, ctx })
		expect(result).toEqual({ kind: "deny" })
	})
})

describe("promptForApproval — risk-first layout", () => {
	function fakeCtx() {
		return {
			hasUI: true,
			ui: {
				select: vi.fn(async () => "Yes — just this call"),
				input: vi.fn(),
				setWorkingVisible: vi.fn(),
				theme: { fg: (_c: string, s: string) => s, bold: (s: string) => s },
			},
			// biome-ignore lint/suspicious/noExplicitAny: minimal stub for test
		} as any
	}

	const ansiEscape = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g")
	function stripAnsi(s: string): string {
		return s.replace(ansiEscape, "")
	}

	it("shows risk badge + command on first line, explanation indented below", async () => {
		const ctx = fakeCtx()
		await promptForApproval({
			toolName: "bash",
			input: { command: "rm -rf docs" },
			ctx,
			subtitle: "Deleting the entire docs directory recursively...",
			riskScore: "high",
		})

		const callArgs = (ctx.ui.select as ReturnType<typeof vi.fn>).mock.calls[0]
		const promptText = callArgs[0] as string
		expect(promptText).toContain("high risk")
		expect(promptText).toContain(ERROR_FG)
		expect(stripAnsi(promptText)).toContain("rm -rf docs")
		expect(promptText).toContain("Deleting the entire docs directory recursively...")
		expect(promptText).toContain("Allow the assistant to run this?")
	})

	it("shows explanation for low risk when subtitle is provided", async () => {
		const ctx = fakeCtx()
		await promptForApproval({
			toolName: "bash",
			input: { command: "ls" },
			ctx,
			subtitle: "harmless listing",
			riskScore: "low",
		})

		const callArgs = (ctx.ui.select as ReturnType<typeof vi.fn>).mock.calls[0]
		const promptText = callArgs[0] as string
		expect(promptText).toContain("low risk")
		expect(promptText).toContain(SUCCESS_FG)
		expect(promptText).toContain("harmless listing")
		expect(promptText).toContain("Allow the assistant to run this?")
	})

	it("shows just the command when no risk score (default mode)", async () => {
		const ctx = fakeCtx()
		await promptForApproval({
			toolName: "bash",
			input: { command: "echo hello" },
			ctx,
		})

		const callArgs = (ctx.ui.select as ReturnType<typeof vi.fn>).mock.calls[0]
		const promptText = callArgs[0] as string
		expect(stripAnsi(promptText)).toContain("bash(echo hello)")
		expect(promptText).toContain("Allow the assistant to run this?")
		expect(promptText).not.toContain("high risk")
		expect(promptText).not.toContain("medium risk")
		expect(promptText).not.toContain("low risk")
	})

	it("shows subtitle without risk badge when riskScore is undefined", async () => {
		const ctx = fakeCtx()
		await promptForApproval({
			toolName: "bash",
			input: { command: "echo hello" },
			ctx,
			subtitle: "some explanation",
		})

		const callArgs = (ctx.ui.select as ReturnType<typeof vi.fn>).mock.calls[0]
		const promptText = callArgs[0] as string
		expect(stripAnsi(promptText)).toContain("bash(echo hello)")
		expect(promptText).toContain("some explanation")
	})
})

describe("buildPermissionChoices — compound bash", () => {
	it.each(["cd /tmp", "pushd /tmp", "popd"])("never offers a remembered approval rule for %s", (command) => {
		for (const readOnlyCommand of [command, `${command} && pwd`]) {
			expect(buildPermissionChoices("bash", { command: readOnlyCommand }).map((choice) => choice.kind)).toEqual([
				"allow-once",
				"deny",
			])
		}
		const choices = buildPermissionChoices("bash", { command: `${command} && npm install` })
		for (const choice of choices) {
			if (choice.kind === "allow-remember" || choice.kind === "allow-remember-wildcard") {
				expect(choice.rules.map((rule) => rule.content)).toEqual([
					choice.kind === "allow-remember" ? "npm install:*" : "npm *",
				])
				expect(choice.label).not.toContain(command)
			}
		}
	})

	// The compound gate re-evaluates each segment individually; remembering a
	// compound sticks when every non-read-only segment has a matching rule.
	it("remembers per-segment narrow rules with disclosed scopes", () => {
		const choices = buildPermissionChoices("bash", { command: "cd /tmp && npm install" })
		expect(choices.map((c) => c.kind)).toEqual(["allow-once", "allow-remember", "allow-remember-wildcard", "deny"])

		const remember = choices.find((c) => c.kind === "allow-remember")
		if (remember?.kind !== "allow-remember") throw new Error("missing remember choice")
		expect(remember.rules.map((r) => r.content)).toEqual(["npm install:*"])
		expect(remember.label).not.toContain("cd")
		expect(remember.label).toContain("bash(npm install:*)")
	})

	it("offers a per-segment wildcard variant as an explicit broader choice", () => {
		const choices = buildPermissionChoices("bash", { command: "cd /tmp && npm install" })
		const wildcard = choices.find((c) => c.kind === "allow-remember-wildcard")
		if (wildcard?.kind !== "allow-remember-wildcard") throw new Error("missing wildcard choice")
		expect(wildcard.rules.map((r) => r.content)).toEqual(["npm *"])
		expect(wildcard.label).toContain("npm *")
	})

	it("omits remember choices when any segment is unscopeable", () => {
		const choices = buildPermissionChoices("bash", { command: "cd /tmp && cat server.log | sh" })
		expect(choices.map((c) => c.kind)).toEqual(["allow-once", "deny"])
	})

	it("omits remember choices for a standalone pipe to a non-filter program", () => {
		// `cat x | sh`: any derived scope can never match the piped command
		// (matchBashRule's single-segment canonical gate), so offering
		// "don't ask again" would silently no-op. Same contract as compounds.
		const choices = buildPermissionChoices("bash", { command: "cat server.log | sh" })
		expect(choices.map((c) => c.kind)).toEqual(["allow-once", "deny"])
	})

	it("keeps remember choices for a standalone whitelisted output-filter pipe", () => {
		// head + read-only filter stages normalize to the head, so the scope
		// DOES match reruns (`b0dbd1a4`) — remember is honest here.
		const choices = buildPermissionChoices("bash", { command: "npm install 2>&1 | tail -20" })
		expect(choices.map((c) => c.kind)).toEqual(["allow-once", "allow-remember", "allow-remember-wildcard", "deny"])
		const remember = choices.find((c) => c.kind === "allow-remember")
		if (remember?.kind !== "allow-remember") throw new Error("missing remember choice")
		expect(remember.rules.map((r) => r.content)).toEqual(["npm install:*"])
	})

	it("offers remember choices when piped stages are whitelisted output filters", () => {
		const choices = buildPermissionChoices("bash", { command: "cd /tmp && npm install 2>&1 | tail -40" })

		expect(choices.map((c) => c.kind)).toEqual(["allow-once", "allow-remember", "allow-remember-wildcard", "deny"])
		const remember = choices.find((c) => c.kind === "allow-remember")
		if (remember?.kind !== "allow-remember") throw new Error("missing remember choice")
		expect(remember.rules.map((r) => r.content)).toEqual(["npm install:*"])
		expect(remember.label).toContain("bash(npm install:*)")
		const wildcard = choices.find((c) => c.kind === "allow-remember-wildcard")
		if (wildcard?.kind !== "allow-remember-wildcard") throw new Error("missing wildcard choice")
		expect(wildcard.rules.map((r) => r.content)).toEqual(["npm *"])
	})

	it("truncates scope disclosure on long compounds", () => {
		const choices = buildPermissionChoices("bash", {
			command: "npm install && npm test && npm run build && npm publish && npm uninstall example",
		})
		const remember = choices.find((c) => c.kind === "allow-remember")
		if (remember?.kind !== "allow-remember") throw new Error("missing remember choice")
		expect(remember.rules).toHaveLength(5)
		expect(remember.label).toContain("+ 2 more")
	})
})
