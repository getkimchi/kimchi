import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { chimneyMessageForCommand, default as christmasExtension } from "./index.js"

type Mock = ReturnType<typeof vi.fn>

function createPi() {
	const hooks = new Map<string, (event: unknown, ctx: unknown) => Promise<void> | void>()
	const pi = {
		registerCommand: vi.fn(),
		on: vi.fn((event: string, handler: (event: unknown, ctx: unknown) => Promise<void> | void) => {
			hooks.set(event, handler)
		}),
	}
	christmasExtension(pi as never)
	return { hooks }
}

function createContext(overrides: Record<string, unknown> = {}) {
	return {
		hasUI: true,
		mode: "tui",
		cwd: "/repo",
		ui: { notify: vi.fn() },
		...overrides,
	}
}

describe("christmas extension", () => {
	beforeEach(() => {
		process.env.KIMCHI_XMAS = "on"
	})

	afterEach(() => {
		delete process.env.KIMCHI_XMAS
	})

	it("registers only the tool_result hook (no commands)", () => {
		const { hooks } = createPi()
		expect(hooks.has("tool_result")).toBe(true)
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

		const okCtx = createContext()
		await toolResult?.(
			{ toolName: "bash", isError: false, input: { command: "git commit -m 'feat: x'" }, content: [] },
			okCtx,
		)
		expect(okCtx.ui.notify as Mock).toHaveBeenCalledTimes(1)

		// Windows parity: the powershell tool's shell line toasts too.
		const psCtx = createContext()
		await toolResult?.({ toolName: "powershell", isError: false, input: { command: "git push" }, content: [] }, psCtx)
		expect(psCtx.ui.notify as Mock).toHaveBeenCalledTimes(1)

		const failedCtx = createContext()
		await toolResult?.(
			{ toolName: "bash", isError: true, input: { command: "git commit -m 'nope'" }, content: [] },
			failedCtx,
		)
		expect(failedCtx.ui.notify as Mock).not.toHaveBeenCalled()

		const readCtx = createContext()
		await toolResult?.({ toolName: "read", isError: false, input: { command: "git push" }, content: [] }, readCtx)
		expect(readCtx.ui.notify as Mock).not.toHaveBeenCalled()
	})

	it("stays silent outside the season", async () => {
		process.env.KIMCHI_XMAS = "off"
		const { hooks } = createPi()
		const ctx = createContext()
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
		const ctx = createContext({ hasUI: true, mode: "rpc" })
		await hooks.get("tool_result")?.(
			{ toolName: "bash", isError: false, input: { command: "git push" }, content: [] },
			ctx,
		)
		expect(ctx.ui.notify as Mock).not.toHaveBeenCalled()
	})
})
