import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { getAgentDir } from "@earendil-works/pi-coding-agent"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { readPRWatchPreference, readPRWatchReplies, writePRWatchPreference } from "./settings.js"

vi.mock("@earendil-works/pi-coding-agent", () => ({ getAgentDir: vi.fn() }))

describe("general PR watching preference", () => {
	let directory: string
	beforeEach(() => {
		directory = mkdtempSync(join(tmpdir(), "pr-watch-preference-"))
		vi.mocked(getAgentDir).mockReturnValue(directory)
	})
	afterEach(() => rmSync(directory, { recursive: true, force: true }))

	it("remembers both decisions in user state without changing shared settings", () => {
		const shared = join(directory, "settings.json")
		writeFileSync(shared, '{"theme":"custom"}\n')
		expect(readPRWatchPreference()).toBeUndefined()
		writePRWatchPreference(true)
		expect(JSON.parse(readFileSync(join(directory, "pr-watch.json"), "utf8"))).toEqual({ enabled: true })
		expect(readPRWatchPreference()).toBe(true)
		writePRWatchPreference(false)
		expect(readPRWatchPreference()).toBe(false)
		expect(readFileSync(shared, "utf8")).toBe('{"theme":"custom"}\n')
	})

	it("does not infer consent from an invalid value or corrupt file, and preserves corruption on write", () => {
		const path = join(directory, "pr-watch.json")
		writeFileSync(path, '{"enabled":"yes"}')
		expect(readPRWatchPreference()).toBeUndefined()
		writeFileSync(path, '{"enabled":')
		expect(readPRWatchPreference()).toBeUndefined()
		expect(() => writePRWatchPreference(true)).toThrow()
		expect(readFileSync(path, "utf8")).toBe('{"enabled":')
	})
})

describe("review thread reply preference", () => {
	let directory: string
	beforeEach(() => {
		directory = mkdtempSync(join(tmpdir(), "pr-watch-replies-"))
		vi.mocked(getAgentDir).mockReturnValue(directory)
	})
	afterEach(() => rmSync(directory, { recursive: true, force: true }))

	it("answers by default and honours an explicit opt-out", () => {
		expect(readPRWatchReplies()).toBe(true)
		writeFileSync(join(directory, "pr-watch.json"), '{"replies":false}')
		expect(readPRWatchReplies()).toBe(false)
		writeFileSync(join(directory, "pr-watch.json"), '{"replies":true}')
		expect(readPRWatchReplies()).toBe(true)
	})

	it("fails closed on corruption instead of answering on a broken file", () => {
		writeFileSync(join(directory, "pr-watch.json"), '{"replies":')
		expect(readPRWatchReplies()).toBe(false)
	})

	it("fails closed on a present but malformed value instead of keeping the default", () => {
		const path = join(directory, "pr-watch.json")
		for (const raw of ['{"replies":"false"}', '{"replies":0}', '{"replies":null}', '{"replies":1}']) {
			writeFileSync(path, raw)
			expect(readPRWatchReplies()).toBe(false)
		}
	})
})
