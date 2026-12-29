import type { ResourceDiagnostic, Skill, SlashCommandInfo } from "@earendil-works/pi-coding-agent"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { _resetSessionSystemPromptStore, recordSessionSystemPrompt } from "../../utils/session-system-prompt-store.js"
import { createContext } from "../__mocks__/context.js"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import { measureSkillsCatalog } from "../prompt-construction/system-prompt.js"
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
	let reportLoad: ReturnType<typeof registerSkillsTelemetry>

	beforeEach(() => {
		pi = createExtensionApi()
		sessionSkills = []
		published = []
		pi.api.events.on(SKILLS_TELEMETRY_CHANNEL, (event) => published.push(event as SkillsTelemetryEvent))
		reportLoad = registerSkillsTelemetry(pi.api, {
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
		const systemPrompt = [
			"# System",
			"",
			"## Skills",
			"",
			"The following skills provide specialized instructions for specific tasks. Use skill_view.",
			"",
			"- **pdf** — Read PDF files",
			"- **xlsx** — Edit spreadsheets",
			"",
			"## Environment",
			"",
			"OS: Linux",
		].join("\n")
		const ctx = createContext({ cwd: CWD })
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

	it.each([
		{
			label: "the issue total and one fact per issue kind the session has",
			diagnostics: [
				{ type: "collision", message: 'name "pdf" collision' },
				{ type: "collision", message: 'name "lint" collision' },
				{ type: "warning", message: "description is required" },
			] as ResourceDiagnostic[],
			issueTotal: 3,
			issueEvents: [
				{ event: "issue", kind: "duplicate_name", count: 2 },
				{ event: "issue", kind: "missing_description", count: 1 },
			],
		},
		{
			label: "an issue total of 0 and no issue facts for a session without issues",
			diagnostics: [] as ResourceDiagnostic[],
			issueTotal: 0,
			issueEvents: [],
		},
	])("publishes $label", async ({ diagnostics, issueTotal, issueEvents }) => {
		const ctx = createContext({ cwd: CWD })
		recordSessionSkillIssues(ctx.sessionManager.getSessionId(), diagnostics)

		await pi.emit("turn_start", { type: "turn_start", turnIndex: 0, timestamp: 0 }, ctx)

		expect(published).toEqual([
			{
				event: "session_state",
				counts: { bundled: 0, harness: 0, external: 0 },
				catalogChars: 0,
				issueTotal,
			},
			...issueEvents,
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
		reportLoad({ trigger: "autoload", name: "pdf", success: false, entryPath: `${BUNDLED}/pdf/SKILL.md` })

		expect(published).toEqual([{ event: "loaded", trigger: "autoload", name: "pdf", success: false }])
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

	it.each([
		{
			label: "a successful bundled /skill command",
			commands: [skillCommand("pdf", `${BUNDLED}/pdf/SKILL.md`)],
			text: "/skill:pdf fill this form",
			source: "interactive" as const,
			expected: { event: "loaded", trigger: "user", name: "pdf", success: true, source: "bundled" },
		},
		{
			label: "a successful external ACP skill invocation rewrite",
			commands: [skillCommand("lint", `${CWD}/.kimchi/skills/lint/SKILL.md`)],
			text: "Invoking skill: lint\n<skill body>",
			source: "rpc" as const,
			expected: { event: "loaded", trigger: "user", name: "lint", success: true, source: "external" },
		},
		{
			label: "an unknown skill that fails without a source",
			commands: [],
			text: "/skill:nope",
			source: "interactive" as const,
			expected: { event: "loaded", trigger: "user", name: "nope", success: false },
		},
		{
			label: "a newline lookup failure that keeps the parsed name",
			commands: [skillCommand("docx", `${BUNDLED}/docx/SKILL.md`)],
			text: "/skill:docx\nsummarize this",
			source: "interactive" as const,
			expected: { event: "loaded", trigger: "user", name: "docx", success: false },
		},
	])("publishes a load for $label", async ({ commands, text, source, expected }) => {
		pi.getCommands.mockReturnValue(commands)

		await pi.emit("input", { type: "input", text, source }, createContext({ cwd: CWD }))

		expect(published).toEqual([expected])
	})

	it.each([
		{ label: "a command with no raw skill name", text: "/skill: docx", source: "interactive" as const },
		{ label: "an ordinary prompt", text: "convert report.pdf", source: "interactive" as const },
		{ label: "extension-sent input", text: "/skill:pdf", source: "extension" as const },
	])("publishes nothing for $label", async ({ text, source }) => {
		pi.getCommands.mockReturnValue([skillCommand("pdf", `${BUNDLED}/pdf/SKILL.md`)])

		await pi.emit("input", { type: "input", text, source }, createContext({ cwd: CWD }))

		expect(published).toEqual([])
	})
})
