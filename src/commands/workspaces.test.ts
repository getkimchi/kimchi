import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ACCOUNT_PATH_ENV } from "../extensions/remote-workspace-prototype-account.js"
import { formatWorkspacesList, runWorkspaces, WORKSPACES_HANDOFF } from "./workspaces.js"

describe("kimchi workspaces", () => {
	let dir: string
	afterEach(() => {
		vi.unstubAllEnvs()
		if (dir) rmSync(dir, { recursive: true, force: true })
	})

	function stubAccount(state: "one" | "many" | "none"): void {
		dir = mkdtempSync(join(tmpdir(), "ws-cmd-"))
		writeFileSync(join(dir, "account.json"), JSON.stringify({ workspaces: state }))
		vi.stubEnv(ACCOUNT_PATH_ENV, join(dir, "account.json"))
	}

	it("lists the sole workspace without sessions", () => {
		stubAccount("one")
		const text = formatWorkspacesList()
		expect(text).toContain("1 workspace")
		expect(text).toContain("storefront-redesign")
		expect(text).not.toContain("Fix flaky checkout tests")
		expect(text).not.toContain("payments-api")
	})

	it("lists several workspaces without sessions under them", () => {
		stubAccount("many")
		const text = formatWorkspacesList()
		expect(text).toContain("2 workspaces")
		expect(text).toContain("storefront-redesign")
		expect(text).toContain("payments-api")
		expect(text).not.toContain("Retry idempotency keys")
	})

	it("explains when the account has no workspaces", () => {
		stubAccount("none")
		expect(formatWorkspacesList()).toContain("No Remote workspaces yet")
	})

	it("list subcommand prints and exits 0", async () => {
		stubAccount("one")
		const log = vi.spyOn(console, "log").mockImplementation(() => {})
		try {
			expect(await runWorkspaces(["list"])).toBe(0)
			expect(log.mock.calls[0]?.[0]).toContain("storefront-redesign")
		} finally {
			log.mockRestore()
		}
	})

	it("help exits 0", async () => {
		const log = vi.spyOn(console, "log").mockImplementation(() => {})
		try {
			expect(await runWorkspaces(["--help"])).toBe(0)
			expect(log.mock.calls.some((call) => String(call[0]).includes("Usage: kimchi workspaces"))).toBe(true)
		} finally {
			log.mockRestore()
		}
	})

	it("unknown subcommand exits 2", async () => {
		const err = vi.spyOn(console, "error").mockImplementation(() => {})
		try {
			expect(await runWorkspaces(["nope"])).toBe(2)
		} finally {
			err.mockRestore()
		}
	})

	it("non-TTY default prints the list", async () => {
		stubAccount("one")
		const log = vi.spyOn(console, "log").mockImplementation(() => {})
		const stdin = process.stdin
		const desc = Object.getOwnPropertyDescriptor(stdin, "isTTY")
		Object.defineProperty(stdin, "isTTY", { configurable: true, value: false })
		try {
			expect(await runWorkspaces([])).toBe(0)
			expect(log.mock.calls[0]?.[0]).toContain("storefront-redesign")
		} finally {
			if (desc) Object.defineProperty(stdin, "isTTY", desc)
			else delete (stdin as { isTTY?: boolean }).isTTY
			log.mockRestore()
		}
	})

	it("exports a handoff sentinel for dispatch", () => {
		expect(typeof WORKSPACES_HANDOFF).toBe("symbol")
	})
})
