import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { gate, type LiveReport, resolveRelease } from "./cli.ts"
import type { ContinuityCheck } from "./continuity.ts"
import type { ProbeComparison } from "./probe.ts"

const execMock = vi.hoisted(() => vi.fn())
vi.mock("node:child_process", () => ({ execFileSync: execMock }))

beforeEach(() => execMock.mockClear())

const report = (over: Partial<LiveReport> = {}): LiveReport => ({
	startedAt: "2026-01-01T00:00:00.000Z",
	model: "kimchi-dev/test-model",
	release: { binary: "/release/kimchi", version: "1.0.0" },
	candidate: { binary: "/candidate/kimchi", version: "2.0.0" },
	...over,
})

const comparison = (over: Partial<ProbeComparison> = {}): ProbeComparison => ({
	server: "server",
	gating: true,
	release: true,
	candidate: false,
	sameTools: true,
	sameSchemas: true,
	verdict: "regression",
	...over,
})

const continuity = (over: Partial<ContinuityCheck> = {}): ContinuityCheck => ({
	step: "candidate-resume",
	name: "session resumed",
	pass: false,
	gating: true,
	...over,
})

describe("resolveRelease", () => {
	it("resolves latest afresh and caches each tag with its archive digest", () => {
		let latestTag = "v9.9.9"
		execMock.mockImplementation((command: string | undefined, args: string[] = []) => {
			// Vitest may probe a mock while resetting it between tests.
			if (!command) return ""
			const url = args.at(-1) ?? ""
			if (command !== "curl") {
				if (command !== "tar") throw new Error(`unexpected command: ${command}`)
				const dir = args[args.indexOf("-C") + 1]
				const tgz = args[1]
				mkdirSync(join(dir, "bin"), { recursive: true })
				writeFileSync(join(dir, "bin", "kimchi"), readFileSync(tgz))
				return ""
			}
			if (url === "https://api.github.com/repos/getkimchi/kimchi/releases/latest") {
				return JSON.stringify({ tag_name: latestTag })
			}
			const output = args[args.indexOf("-o") + 1]
			mkdirSync(dirname(output), { recursive: true })
			writeFileSync(output, `archive:${url}`)
			return ""
		})
		const cache = mkdtempSync(join(tmpdir(), "release-cache-"))

		const first = resolveRelease("latest", cache)
		latestTag = "v10.0.0"
		const second = resolveRelease("latest", cache)

		expect(first.binary).toBe(join(cache, "release-v9.9.9", "bin", "kimchi"))
		expect(second.binary).toBe(join(cache, "release-v10.0.0", "bin", "kimchi"))
		expect(readFileSync(first.binary, "utf8")).toContain("v9.9.9")
		expect(readFileSync(second.binary, "utf8")).toContain("v10.0.0")
		expect(first.archiveSha256).toBe(
			createHash("sha256")
				.update("archive:https://github.com/getkimchi/kimchi/releases/download/v9.9.9/kimchi_linux_amd64.tar.gz")
				.digest("hex"),
		)
		expect(second.archiveSha256).not.toBe(first.archiveSha256)
	})
})

describe("gate", () => {
	it("accepts non-gating failures and non-regression probe verdicts", () => {
		const result = gate(
			report({
				probe: {
					release: [],
					candidate: [],
					comparison: [
						comparison({ server: "deepwiki", gating: false }),
						comparison({ server: "improved", candidate: true, verdict: "fixed" }),
						comparison({ server: "already-broken", release: false, verdict: "both-fail" }),
					],
				},
				continuity: {
					pass: false,
					checks: [continuity({ gating: false })],
					sessionFile: null,
					builds: [],
					configDiff: [],
					steps: [],
				},
			}),
		)
		expect(result).toEqual({ pass: true, reasons: [] })
	})

	it("reports every gating regression reason", () => {
		const result = gate(
			report({
				probe: {
					release: [],
					candidate: [],
					comparison: [
						comparison({ server: "filesystem" }),
						comparison({ server: "memory", candidate: true, sameSchemas: false, verdict: "drift" }),
					],
				},
				ab: {
					verdicts: [
						{
							scenario: "fix tests",
							covers: "tools",
							release: true,
							candidate: false,
							releaseAttempts: "1/1",
							candidateAttempts: "0/1",
							verdict: "regression",
						},
					],
					usage: { input: 0, output: 0 },
				},
				continuity: {
					pass: false,
					checks: [continuity({ name: "history carried" })],
					sessionFile: null,
					builds: [],
					configDiff: [],
					steps: [],
				},
			}),
		)
		expect(result).toEqual({
			pass: false,
			reasons: [
				"MCP probe regression: filesystem",
				"MCP tool inventory/schema drift: memory",
				"scenario regression: fix tests",
				"continuity: history carried",
			],
		})
	})
})
