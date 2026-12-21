import { visibleWidth } from "@earendil-works/pi-tui"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { chimneyMessageForCommand, default as christmasExtension } from "./index.js"
import { SNOW_GLOBE_TOTAL_FRAMES, SnowGlobeComponent, snowGlobeLines } from "./snow-globe.js"

type Mock = ReturnType<typeof vi.fn>

interface CommandConfig {
	description: string
	handler: (args: string, ctx: unknown) => Promise<void> | void
}

function createPi() {
	const commands = new Map<string, CommandConfig>()
	const hooks = new Map<string, (event: unknown, ctx: unknown) => Promise<void> | void>()
	const sendUserMessage = vi.fn()
	const exec = vi.fn(async () => ({ code: 0, stdout: "src/a.ts\nsrc/b.ts\nsrc/c.ts\n", stderr: "", killed: false }))
	const pi = {
		registerCommand: vi.fn((name: string, config: CommandConfig) => {
			commands.set(name, config)
		}),
		on: vi.fn((event: string, handler: (event: unknown, ctx: unknown) => Promise<void> | void) => {
			hooks.set(event, handler)
		}),
		sendUserMessage,
		exec,
	}
	christmasExtension(pi as never)
	return { commands, hooks, sendUserMessage, exec }
}

function createCommandCtx(overrides: Record<string, unknown> = {}) {
	return {
		hasUI: true,
		mode: "tui",
		cwd: "/repo",
		ui: { notify: vi.fn(), setWidget: vi.fn() },
		...overrides,
	}
}

function sentTexts(sendUserMessage: Mock): string[] {
	return sendUserMessage.mock.calls.map((call) => String(call[0]))
}

describe("christmas extension", () => {
	beforeEach(() => {
		process.env.KIMCHI_XMAS = "on"
	})

	afterEach(() => {
		delete process.env.KIMCHI_XMAS
	})

	it("registers /workshop and /shake commands and the tool_result hook", () => {
		const { commands, hooks } = createPi()
		expect(commands.has("workshop")).toBe(true)
		expect(commands.has("shake")).toBe(true)
		expect(hooks.has("tool_result")).toBe(true)
	})
})

describe("/workshop", () => {
	beforeEach(() => {
		process.env.KIMCHI_XMAS = "on"
	})

	afterEach(() => {
		delete process.env.KIMCHI_XMAS
	})

	it("notifies and sends an elves' prompt for today's lucky file", async () => {
		const { commands, sendUserMessage } = createPi()
		const ctx = createCommandCtx()
		await commands.get("workshop")?.handler("", ctx)

		expect((ctx.ui.notify as Mock).mock.calls[0][0]).toContain("today's lucky file")
		const texts = sentTexts(sendUserMessage as Mock)
		expect(texts).toHaveLength(1)
		expect(texts[0]).toContain("Elves' workshop")
		expect(texts[0]).toMatch(/src\/[abc]\.ts/)
		expect(texts[0]).toContain("do not edit anything yet")
	})

	it("passes the apply flag through to the prompt", async () => {
		const { commands, sendUserMessage } = createPi()
		await commands.get("workshop")?.handler("apply", createCommandCtx())
		const text = sentTexts(sendUserMessage as Mock)[0]
		expect(text).toContain("implement that one improvement now")
		expect(text).not.toContain("do not edit anything yet")
	})

	it("picks the same file for the same day and repo", async () => {
		const { commands, sendUserMessage } = createPi()
		const picks = new Set<string>()
		for (let i = 0; i < 5; i++) {
			;(sendUserMessage as Mock).mockClear()
			await commands.get("workshop")?.handler("", createCommandCtx())
			picks.add(sentTexts(sendUserMessage as Mock)[0].match(/src\/[abc]\.ts/)?.[0] ?? "none")
		}
		expect(picks.size).toBe(1)
	})

	it("stays closed outside the season", async () => {
		process.env.KIMCHI_XMAS = "off"
		const { commands, sendUserMessage } = createPi()
		const ctx = createCommandCtx()
		await commands.get("workshop")?.handler("", ctx)
		expect((ctx.ui.notify as Mock).mock.calls[0][0]).toContain("closed")
		expect(sentTexts(sendUserMessage as Mock)).toHaveLength(0)
	})

	it("warns when the repo has no gift-worthy files", async () => {
		const { commands, exec } = createPi()
		exec.mockResolvedValueOnce({ code: 0, stdout: "", stderr: "", killed: false })
		const ctx = createCommandCtx()
		await commands.get("workshop")?.handler("", ctx)
		expect((ctx.ui.notify as Mock).mock.calls[0][0]).toContain("no gift-worthy")
	})
})

describe("/shake", () => {
	beforeEach(() => {
		process.env.KIMCHI_XMAS = "on"
	})

	afterEach(() => {
		delete process.env.KIMCHI_XMAS
	})

	it("mounts the snow globe widget below the editor during the season", async () => {
		const { commands } = createPi()
		const ctx = createCommandCtx()
		await commands.get("shake")?.handler("", ctx)

		const setWidget = ctx.ui.setWidget as Mock
		expect(setWidget).toHaveBeenCalled()
		const last = setWidget.mock.calls.at(-1)
		expect(last?.[0]).toBe("kimchi-xmas-globe")
		expect(last?.[2]).toEqual({ placement: "belowEditor" })
		const component = last?.[1]({ requestRender: vi.fn() }, {})
		expect(component.render(80).length).toBeGreaterThan(4)
	})

	it("stays packed away outside the season", async () => {
		process.env.KIMCHI_XMAS = "off"
		const { commands } = createPi()
		const ctx = createCommandCtx()
		await commands.get("shake")?.handler("", ctx)
		expect((ctx.ui.setWidget as Mock).mock.calls).toHaveLength(0)
		expect((ctx.ui.notify as Mock).mock.calls[0][0]).toContain("packed away")
	})
})

describe("chimney delivery messages", () => {
	it("matches commits, pushes, and PR creation", () => {
		expect(chimneyMessageForCommand("git commit -m 'x'")).toContain("chimney")
		expect(chimneyMessageForCommand("git push origin main")).toContain("Sleigh")
		expect(chimneyMessageForCommand("gh pr create --title hi")).toContain("Gift-wrapped")
		expect(chimneyMessageForCommand("glab mr create")).toContain("Gift-wrapped")
	})

	it("ignores unrelated commands, quoted mentions, and lookalike subcommands", () => {
		expect(chimneyMessageForCommand("git status")).toBeUndefined()
		expect(chimneyMessageForCommand("npm test")).toBeUndefined()
		// Quoted mentions inside another command must not toast.
		expect(chimneyMessageForCommand("echo 'ran git commit earlier'")).toBeUndefined()
		expect(chimneyMessageForCommand('git log --grep "git push"')).toBeUndefined()
		// Distinct plumbing subcommands.
		expect(chimneyMessageForCommand("git commit-tree -p HEAD")).toBeUndefined()
		expect(chimneyMessageForCommand("git pushd somewhere")).toBeUndefined()
	})

	it("matches compound shell lines after separators", () => {
		expect(chimneyMessageForCommand("git add . && git commit -m 'x'")).toContain("chimney")
		expect(chimneyMessageForCommand("make test; git push")).toContain("Sleigh")
	})

	it("matches multi-line scripts (commands on continuation lines)", () => {
		expect(chimneyMessageForCommand("cd /repo\ngit commit -m 'x'")).toContain("chimney")
		expect(chimneyMessageForCommand("./ci.sh\n\ngit push")).toContain("Sleigh")
	})

	it("matches indented continuation lines", () => {
		expect(chimneyMessageForCommand("  git commit -m 'indented'\n\tgit status")).toContain("chimney")
	})

	it("pins the quoted-separator limitation (spurious toast, harmless by design)", () => {
		// A separator inside a quoted string still fires — quote-aware shell
		// parsing is out of scope for a cosmetic toast. Pinned so any change
		// here is deliberate.
		expect(chimneyMessageForCommand('echo "a; git commit done"')).toBeDefined()
	})

	it("notifies only for successful bash deliveries during the season", async () => {
		process.env.KIMCHI_XMAS = "on"
		const { hooks } = createPi()
		const toolResult = hooks.get("tool_result")

		const okCtx = createCommandCtx()
		await toolResult?.(
			{ toolName: "bash", isError: false, input: { command: "git commit -m 'feat: x'" }, content: [] },
			okCtx,
		)
		expect(okCtx.ui.notify as Mock).toHaveBeenCalledTimes(1)

		// Windows parity: the powershell tool's shell line toasts too.
		const psCtx = createCommandCtx()
		await toolResult?.({ toolName: "powershell", isError: false, input: { command: "git push" }, content: [] }, psCtx)
		expect(psCtx.ui.notify as Mock).toHaveBeenCalledTimes(1)

		const failedCtx = createCommandCtx()
		await toolResult?.(
			{ toolName: "bash", isError: true, input: { command: "git commit -m 'nope'" }, content: [] },
			failedCtx,
		)
		expect(failedCtx.ui.notify as Mock).not.toHaveBeenCalled()

		const readCtx = createCommandCtx()
		await toolResult?.({ toolName: "read", isError: false, input: { command: "git push" }, content: [] }, readCtx)
		expect(readCtx.ui.notify as Mock).not.toHaveBeenCalled()
	})

	it("stays silent outside the season", async () => {
		process.env.KIMCHI_XMAS = "off"
		const { hooks } = createPi()
		const ctx = createCommandCtx()
		await hooks.get("tool_result")?.(
			{ toolName: "bash", isError: false, input: { command: "git push" }, content: [] },
			ctx,
		)
		expect(ctx.ui.notify as Mock).not.toHaveBeenCalled()
	})

	it("never notifies in non-TUI modes (ACP wire stays silent)", async () => {
		process.env.KIMCHI_XMAS = "on"
		const { hooks } = createPi()
		// ACP always binds a uiContext, so hasUI is true there — only the mode
		// gate keeps seasonal toasts off the wire for clients that opted into
		// nothing (docs/acp-compat.md).
		const ctx = createCommandCtx({ hasUI: true, mode: "rpc" })
		await hooks.get("tool_result")?.(
			{ toolName: "bash", isError: false, input: { command: "git push" }, content: [] },
			ctx,
		)
		expect(ctx.ui.notify as Mock).not.toHaveBeenCalled()
	})
})

describe("snow globe", () => {
	it("renders the globe with the hatted pepper inside", () => {
		const lines = snowGlobeLines(0)
		expect(lines.join("")).toContain("╭")
		expect(lines.join("")).toContain("▄▄█████")
	})

	it("is deterministic per frame and moves through phases", () => {
		expect(snowGlobeLines(7)).toEqual(snowGlobeLines(7))
		expect(snowGlobeLines(3)).not.toEqual(snowGlobeLines(9))
		// After settling, the last frames hold still.
		expect(snowGlobeLines(SNOW_GLOBE_TOTAL_FRAMES - 2)).toEqual(snowGlobeLines(SNOW_GLOBE_TOTAL_FRAMES - 1))
	})

	it("keeps every line within the render width", () => {
		for (let frame = 0; frame < SNOW_GLOBE_TOTAL_FRAMES; frame += 5) {
			for (const line of snowGlobeLines(frame)) {
				expect(visibleWidth(line)).toBeLessThanOrEqual(24)
			}
		}
	})

	it("auto-completes after the total frames and stops its timer", () => {
		vi.useFakeTimers()
		try {
			const onDone = vi.fn()
			const requestRender = vi.fn()
			const globe = new SnowGlobeComponent(onDone)
			globe.start(requestRender)

			vi.advanceTimersByTime((SNOW_GLOBE_TOTAL_FRAMES + 2) * 90)
			expect(onDone).toHaveBeenCalledTimes(1)
			// No further renders after completion.
			const renders = requestRender.mock.calls.length
			vi.advanceTimersByTime(5 * 90)
			expect(requestRender.mock.calls.length).toBe(renders)
		} finally {
			vi.useRealTimers()
		}
	})

	it("stops cleanly on dispose", () => {
		vi.useFakeTimers()
		try {
			const onDone = vi.fn()
			const globe = new SnowGlobeComponent(onDone)
			globe.start(vi.fn())
			globe.dispose()
			vi.advanceTimersByTime(10_000)
			expect(onDone).not.toHaveBeenCalled()
		} finally {
			vi.useRealTimers()
		}
	})
})
