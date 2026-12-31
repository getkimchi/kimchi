import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { type ConversationDeps, ConversationError } from "./conversation.js"
import { buildReportLog, readRunLogLines } from "./log.js"

const directories: string[] = []
const identity = async <T>(value: T): Promise<T> => value
const baseDeps: ConversationDeps = { redact: identity, homeDir: "", userName: "", hostName: "" }

function temporaryDirectory(): string {
	const directory = mkdtempSync(join(tmpdir(), "report-log-"))
	directories.push(directory)
	return directory
}

afterEach(() => {
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe("readRunLogLines", () => {
	it("keeps only this process's current writes and their continuation lines", () => {
		const path = join(temporaryDirectory(), "tui.log")
		const before = "2026-01-08T00:00:01.000Z"
		const current = "2026-01-08T00:00:02.000Z"
		const later = "2026-01-08T00:00:03.000Z"
		writeFileSync(
			path,
			[
				"orphaned output",
				`${current} 99 another process`,
				"another process continuation",
				`${before} 42 older write`,
				"older continuation",
				`${current} 42 kept write`,
				"    at first",
				"    at second",
				"    at third",
				"    at fourth",
				`${later} 42 latest write`,
				"",
				"",
			].join("\n"),
		)
		expect(readRunLogLines(path, 42, Date.parse(current))).toEqual([
			`${current} kept write`,
			"    at first",
			"    at second",
			"    at third",
			"    at fourth",
			`${later} latest write`,
			"",
		])
	})

	it("returns no lines for a missing file or a directory", () => {
		const directory = temporaryDirectory()
		const missing = join(directory, "missing.log")
		expect(readRunLogLines(missing, process.pid, 0)).toEqual([])
		mkdirSync(missing)
		expect(readRunLogLines(missing, process.pid, 0)).toEqual([])
	})
})

describe("buildReportLog", () => {
	it("is absent without lines", async () => {
		await expect(buildReportLog([], baseDeps)).resolves.toBeUndefined()
	})

	it("keeps the newest lines within 256 KB and counts older lines", async () => {
		const lines = ["oldest", "second", "third", "newest"].map((name) => `${name}:${"🚀".repeat(20_000)}`)
		const result = await buildReportLog(lines, baseDeps)
		expect(result?.bytes).toBeLessThanOrEqual(256 * 1024)
		expect(result?.lines).toBe(3)
		expect(result?.leftOut).toBe(1)
		expect(result?.text).not.toContain("oldest")
		expect(result?.text.startsWith("second:")).toBe(true)
		expect(result?.text.endsWith("🚀\n")).toBe(true)
	})

	it("keeps the newest 256 KB without cutting the middle", async () => {
		const lines = Array.from({ length: 6_000 }, (_, index) => {
			const prefix = `line-${index}:`
			return `${prefix}${"x".repeat(100 - prefix.length)}`
		})
		const result = await buildReportLog(lines, baseDeps)
		const resultLines = result?.text.trimEnd().split("\n") ?? []
		const resultNumbers = resultLines.map((line) => Number(/^line-(\d+):/.exec(line)?.[1]))
		const expectedCount = Math.floor((256 * 1024) / 101)
		const expectedFirst = lines.length - expectedCount
		expect(result?.text).not.toContain("characters removed")
		expect(resultNumbers[0]).toBe(expectedFirst)
		expect(resultNumbers.at(-1)).toBe(lines.length - 1)
		expect(resultNumbers).toEqual(Array.from({ length: expectedCount }, (_, index) => expectedFirst + index))
		expect(result?.leftOut).toBe(expectedFirst)
		expect((result?.lines ?? 0) + (result?.leftOut ?? 0)).toBe(lines.length)
	})

	it("does not send older lines through the redaction", async () => {
		const seed = ["discarded", "log", "seed"].join("-")
		const redacted: unknown[] = []
		const lines = Array.from({ length: 4_000 }, (_, index) => `line-${index}:${"x".repeat(100)}`)
		lines[0] = `oldest ${seed}`
		const result = await buildReportLog(lines, {
			...baseDeps,
			redact: async <T>(value: T): Promise<T> => {
				redacted.push(value)
				return value
			},
		})
		const redactedText = redacted.map((value) => (typeof value === "string" ? value : JSON.stringify(value))).join("\n")
		expect(redactedText).not.toContain(seed)
		expect(result?.text).not.toContain(seed)
	})

	it("cuts only a single very long line", async () => {
		const result = await buildReportLog(["before", "x".repeat(300_000), "after"], baseDeps)
		expect(result?.text.match(/characters removed/g)).toHaveLength(1)
		expect(result?.text.startsWith("before\n")).toBe(true)
		expect(result?.text.endsWith("\nafter\n")).toBe(true)
	})

	it("sees a multi-line secret inside one chunk", async () => {
		const keyLines = [
			["A".repeat(32), "A".repeat(32)].join(""),
			["B".repeat(32), "B".repeat(32)].join(""),
			["C".repeat(32), "C".repeat(32)].join(""),
		]
		const lines = ["ordinary before", ...keyLines, "ordinary after"]
		const input = lines.join("\n")
		for (const line of keyLines) expect(input).toContain(line)
		const result = await buildReportLog(lines, baseDeps)
		for (const line of keyLines) expect(result?.text).not.toContain(line)
	})

	it("cleans every secret and identity using the conversation steps", async () => {
		const password = ["sword", "fish"].join("")
		const apiKey = ["sk-", "fakeLogKey1234567890"].join("")
		const email = ["private.log", "example.com"].join("@")
		const homeDir = ["/Users", "private-log-user"].join("/")
		const userName = ["private", "log", "user"].join("-")
		const hostName = ["private", "log", "host"].join("-")
		const gitUserName = ["Commit", "Author"].join(" ")
		const keyLines = ["A".repeat(64), "B".repeat(64), "C".repeat(64)]
		const lines = [
			`password: ${password}`,
			`PASSWORD = ${password}`,
			`api key ${apiKey}`,
			...keyLines,
			`mail ${email}`,
			`paths ${homeDir}/project`,
			`account ${userName}`,
			`machine ${hostName}`,
			`author ${gitUserName}`,
		]
		const input = lines.join("\n")
		for (const secret of [password, apiKey, email, homeDir, userName, hostName, gitUserName, ...keyLines]) {
			expect(input).toContain(secret)
		}
		const redactString = (value: string): string =>
			value.replaceAll(apiKey, "[REDACTED-OPENAI_API_KEY]").replaceAll(email, "[REDACTED-EMAIL_ADDRESS]")
		const redact = async <T>(value: T): Promise<T> => {
			if (typeof value === "string") return redactString(value) as T
			if (Array.isArray(value)) {
				return value.map((item) => (typeof item === "string" ? redactString(item) : item)) as T
			}
			return value
		}
		const result = await buildReportLog(lines, {
			redact,
			homeDir,
			userName,
			hostName,
			gitUserName,
		})
		for (const secret of [password, apiKey, email, homeDir, userName, hostName, gitUserName, ...keyLines]) {
			expect(result?.text).not.toContain(secret)
		}
		expect(result?.redactions).toBeGreaterThan(0)
	})

	it("removes a data URL that has a charset", async () => {
		const payload = Buffer.from('{"version":3,"sources":[]}').toString("base64")
		const text = ["//# sourceMappingURL=data:application/json", ";charset=utf-8", ";base64,", payload].join("")
		const result = await buildReportLog([text], baseDeps)
		expect(result?.text).toContain("[data removed]")
	})

	it("fails a surviving final image check with the conversation reason", async () => {
		await expect(buildReportLog(["prefix ;base64,abcdefghijklmnop suffix"], baseDeps)).rejects.toEqual(
			expect.objectContaining({ name: "ConversationError", reason: "image" }),
		)
	})

	it("maps a redaction failure without exposing its error", async () => {
		await expect(
			buildReportLog(["safe"], {
				...baseDeps,
				redact: async () => {
					throw new Error("sensitive redaction detail")
				},
			}),
		).rejects.toEqual(expect.objectContaining({ name: "ConversationError", reason: "redaction" }))
	})

	it("honors an aborted signal", async () => {
		const controller = new AbortController()
		controller.abort()
		await expect(buildReportLog(["safe"], { ...baseDeps, signal: controller.signal })).rejects.toEqual(
			new ConversationError("cancelled"),
		)
	})
})
