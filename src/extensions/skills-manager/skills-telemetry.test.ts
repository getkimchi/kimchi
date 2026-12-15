import type { Skill, SlashCommandInfo } from "@earendil-works/pi-coding-agent"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { _resetSessionSystemPromptStore, recordSessionSystemPrompt } from "../../utils/session-system-prompt-store.js"
import { createContext } from "../__mocks__/context.js"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import { buildSystemPrompt, measureSkillsCatalog } from "../prompt-construction/system-prompt.js"
import { _resetSessionSkillIssues, getSessionSkillIssues, recordSessionSkillIssues } from "./skill-issues.js"
import { registerSkillsTelemetry } from "./skills-telemetry.js"
import { SKILLS_TELEMETRY_CHANNEL, type SkillsTelemetryEvent } from "./telemetry-events.js"

const BUNDLED = "/opt/kimchi/skills"
const HARNESS = "/home/dev/.config/kimchi/harness/skills"
const CWD = "/work/app"

function skill(name: string, filePath: string): Skill {
	return {
		name,
		description: `${name} skill`,
		filePath,
		baseDir: filePath.replace(/\/SKILL\.md$/, ""),
		sourceInfo: { path: filePath, source: "local", scope: "user", origin: "top-level" },
		disableModelInvocation: false,
	}
}

function skillCommand(name: string, path: string): SlashCommandInfo {
	return {
		name: `skill:${name}`,
		description: `${name} skill`,
		source: "skill",
		sourceInfo: { path, source: "local", scope: "user", origin: "top-level" },
	}
}

describe("registerSkillsTelemetry", () => {
	let pi: ReturnType<typeof createExtensionApi>
	let sessionSkills: Skill[]
	let published: SkillsTelemetryEvent[]

	beforeEach(() => {
		pi = createExtensionApi()
		sessionSkills = []
		published = []
		pi.api.events.on(SKILLS_TELEMETRY_CHANNEL, (event) => published.push(event as SkillsTelemetryEvent))
		registerSkillsTelemetry(pi.api, {
			bundledDir: BUNDLED,
			harnessDir: HARNESS,
			listSessionSkills: () => sessionSkills,
		})
	})

	afterEach(() => {
		_resetSessionSystemPromptStore()
		_resetSessionSkillIssues()
	})

	it("publishes the session's skills by source and the catalog size at the first turn", async () => {
		sessionSkills = [
			skill("pdf", `${BUNDLED}/pdf/SKILL.md`),
			skill("xlsx", `${BUNDLED}/xlsx/SKILL.md`),
			skill("deploy", `${HARNESS}/deploy/SKILL.md`),
			skill("lint", `${CWD}/.kimchi/skills/lint/SKILL.md`),
		]
		const systemPrompt = buildSystemPrompt({
			tools: [],
			env: {
				os: "Linux",
				rawPlatform: "linux",
				cpuArchitecture: "x64",
				shell: "bash",
				osVersion: "6",
				username: "dev",
				homeDir: "/home/dev",
				cwd: CWD,
				documentsDir: `${CWD}/.kimchi/docs`,
				localDate: "2026-12-15",
				isGitRepo: false,
			},
			skills: sessionSkills,
			mode: "single",
		})
		const ctx = createContext({ cwd: CWD })
		// prompt-construction captures the final prompt at agent_start.
		recordSessionSystemPrompt(ctx.sessionManager.getSessionId(), systemPrompt)

		await pi.emit("turn_start", { type: "turn_start", turnIndex: 0, timestamp: 0 }, ctx)

		expect(measureSkillsCatalog(systemPrompt)).toBeGreaterThan(0)
		expect(published).toEqual([
			{
				event: "session_state",
				counts: { bundled: 2, harness: 1, external: 1 },
				catalogChars: measureSkillsCatalog(systemPrompt),
			},
		])
	})

	it("publishes the issue total and one fact per issue kind the session has", async () => {
		const ctx = createContext({ cwd: CWD })
		// The prompt wrapper records pi's skill diagnostics before the turn.
		recordSessionSkillIssues(ctx.sessionManager.getSessionId(), [
			{ type: "collision", message: 'name "pdf" collision' },
			{ type: "collision", message: 'name "lint" collision' },
			{ type: "warning", message: "description is required" },
		])

		await pi.emit("turn_start", { type: "turn_start", turnIndex: 0, timestamp: 0 }, ctx)

		expect(published).toEqual([
			{
				event: "session_state",
				counts: { bundled: 0, harness: 0, external: 0 },
				catalogChars: 0,
				issueTotal: 3,
			},
			{ event: "issue", kind: "duplicate_name", count: 2 },
			{ event: "issue", kind: "missing_description", count: 1 },
		])
	})

	it("forgets the issue counts at session start, so a reload without a prompt leaves them out", async () => {
		const ctx = createContext({ cwd: CWD })
		recordSessionSkillIssues(ctx.sessionManager.getSessionId(), [
			{ type: "collision", message: 'name "pdf" collision' },
		])

		// /reload: pi reloads the skills, then emits session_start; the next run is a wake, not a prompt.
		await pi.emit("session_start", { type: "session_start", reason: "reload" }, ctx)
		await pi.emit("turn_start", { type: "turn_start", turnIndex: 0, timestamp: 0 }, ctx)

		expect(getSessionSkillIssues(ctx.sessionManager.getSessionId())).toBeUndefined()
		expect(published).toEqual([expect.not.objectContaining({ issueTotal: expect.anything() })])
		expect(published[0]).toMatchObject({ event: "session_state" })
	})

	it("publishes a failed load without a source, even when a skill file was found", () => {
		const reportLoad = registerSkillsTelemetry(pi.api, {
			bundledDir: BUNDLED,
			harnessDir: HARNESS,
			listSessionSkills: () => [],
		})

		reportLoad({ trigger: "autoload", name: "pdf", success: false, entryPath: `${BUNDLED}/pdf/SKILL.md` })

		expect(published).toEqual([{ event: "loaded", trigger: "autoload", name: "pdf", success: false }])
	})

	it("publishes an issue total of 0 and no issue facts for a session without issues", async () => {
		const ctx = createContext({ cwd: CWD })
		recordSessionSkillIssues(ctx.sessionManager.getSessionId(), [])

		await pi.emit("turn_start", { type: "turn_start", turnIndex: 0, timestamp: 0 }, ctx)

		expect(published).toEqual([expect.objectContaining({ event: "session_state", issueTotal: 0 })])
	})

	it("publishes the session state once per session start", async () => {
		const ctx = createContext({ cwd: CWD })
		await pi.emit("turn_start", { type: "turn_start", turnIndex: 0, timestamp: 0 }, ctx)
		await pi.emit("turn_start", { type: "turn_start", turnIndex: 0, timestamp: 0 }, ctx)
		expect(published).toHaveLength(1)

		await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx)
		await pi.emit("turn_start", { type: "turn_start", turnIndex: 0, timestamp: 0 }, ctx)
		expect(published).toHaveLength(2)
		expect(published[0]).toMatchObject({ catalogChars: 0 })
	})

	it("publishes a user load for /skill:<name> with the command's source", async () => {
		pi.getCommands.mockReturnValue([skillCommand("pdf", `${BUNDLED}/pdf/SKILL.md`)])

		await pi.emit("input", { type: "input", text: "/skill:pdf fill this form", source: "interactive" }, createContext())

		expect(published).toEqual([{ event: "loaded", trigger: "user", name: "pdf", success: true, source: "bundled" }])
	})

	it("publishes a user load for the ACP server's skill invocation rewrite", async () => {
		pi.getCommands.mockReturnValue([skillCommand("lint", `${CWD}/.kimchi/skills/lint/SKILL.md`)])

		await pi.emit(
			"input",
			{ type: "input", text: "Invoking skill: lint\n<skill body>", source: "rpc" },
			createContext({ cwd: CWD }),
		)

		expect(published).toEqual([{ event: "loaded", trigger: "user", name: "lint", success: true, source: "external" }])
	})

	it("publishes a failed user load, without a source, for a skill pi does not know", async () => {
		await pi.emit("input", { type: "input", text: "/skill:nope", source: "interactive" }, createContext())

		expect(published).toEqual([{ event: "loaded", trigger: "user", name: "nope", success: false }])
	})

	it("keeps the shared parsed name when pi's literal-space lookup fails on a newline", async () => {
		pi.getCommands.mockReturnValue([skillCommand("docx", `${BUNDLED}/docx/SKILL.md`)])

		await pi.emit(
			"input",
			{ type: "input", text: "/skill:docx\nsummarize this", source: "interactive" },
			createContext(),
		)

		expect(published).toEqual([{ event: "loaded", trigger: "user", name: "docx", success: false }])
	})

	it("publishes nothing when the shared parser finds no raw skill name", async () => {
		await pi.emit("input", { type: "input", text: "/skill: docx", source: "interactive" }, createContext())

		expect(published).toEqual([])
	})

	it("publishes nothing for ordinary prompts and extension-sent input", async () => {
		pi.getCommands.mockReturnValue([skillCommand("pdf", `${BUNDLED}/pdf/SKILL.md`)])

		await pi.emit("input", { type: "input", text: "convert report.pdf", source: "interactive" }, createContext())
		await pi.emit("input", { type: "input", text: "/skill:pdf", source: "extension" }, createContext())

		expect(published).toEqual([])
	})
})
