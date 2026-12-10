import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
	clearSessionGitConnected,
	looksLikeRemoteGitAuthCommand,
	markSessionGitConnected,
	needsInContextGitConnect,
	prototypeGitAuth,
	writePrototypeGitAuth,
} from "./remote-workspace-prototype-git-auth.js"

describe("prototype git auth", () => {
	let dir: string
	afterEach(() => {
		clearSessionGitConnected()
		if (dir) rmSync(dir, { recursive: true, force: true })
	})

	it("defaults to connected when no file is set", () => {
		expect(prototypeGitAuth(undefined)).toBe("connected")
		expect(prototypeGitAuth("/missing/git-auth.json")).toBe("connected")
	})

	it("reads disconnected from the host file", () => {
		dir = mkdtempSync(join(tmpdir(), "git-auth-"))
		const file = join(dir, "git-auth.json")
		writeFileSync(file, `${JSON.stringify({ gitAuth: "disconnected" })}\n`)
		expect(prototypeGitAuth(file)).toBe("disconnected")
	})

	it("writes git auth for the host file", () => {
		dir = mkdtempSync(join(tmpdir(), "git-auth-"))
		const file = join(dir, "git-auth.json")
		writePrototypeGitAuth("disconnected", file)
		expect(prototypeGitAuth(file)).toBe("disconnected")
		writePrototypeGitAuth("connected", file)
		expect(prototypeGitAuth(file)).toBe("connected")
	})

	it("needs an in-context prompt only while disconnected and not yet connected this session", () => {
		dir = mkdtempSync(join(tmpdir(), "git-auth-"))
		const file = join(dir, "git-auth.json")
		writePrototypeGitAuth("disconnected", file)
		const prev = process.env.KIMCHI_REMOTE_PROTOTYPE_GIT_AUTH
		process.env.KIMCHI_REMOTE_PROTOTYPE_GIT_AUTH = file
		try {
			expect(needsInContextGitConnect("demo")).toBe(true)
			markSessionGitConnected("demo")
			expect(needsInContextGitConnect("demo")).toBe(false)
			expect(needsInContextGitConnect("other")).toBe(true)
		} finally {
			if (prev === undefined) delete process.env.KIMCHI_REMOTE_PROTOTYPE_GIT_AUTH
			else process.env.KIMCHI_REMOTE_PROTOTYPE_GIT_AUTH = prev
		}
	})

	it("detects remote git commands that need hosting credentials", () => {
		expect(looksLikeRemoteGitAuthCommand("git clone https://github.com/acme/shop.git")).toBe(true)
		expect(looksLikeRemoteGitAuthCommand("git fetch origin")).toBe(true)
		expect(looksLikeRemoteGitAuthCommand("git status")).toBe(false)
		expect(looksLikeRemoteGitAuthCommand("ls -la")).toBe(false)
	})
})
