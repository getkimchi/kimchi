import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { latestAgentChatRequest } from "../tui/support/fake-openai-server.js"
import { type AcpFixture, STARTUP_TIMEOUT_MS, startAcpFixture } from "./support/acp-fixture.js"
import { commandNames, prompt, waitFor } from "./support/scenarios.js"

function seedSkill(root: string, name: string) {
	const dir = join(root, name)
	mkdirSync(dir, { recursive: true })
	writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: A fixture skill\n---\nSkill body`)
}

describe("ACP session prompt and resource options", () => {
	let fixture: AcpFixture
	let cwd: string
	const setup = (text: string, mode: "append" | "override" = "override") => ({
		mode,
		content: [{ type: "text" as const, text }],
	})
	const resources = { "kimchi.dev": { noSkills: true, noContextFiles: true, additionalSkillPaths: ["client-skills"] } }

	beforeEach(async () => {
		fixture = await startAcpFixture({
			artifactName: "session-setup-options",
			responses: [],
			trustWorkDir: true,
			seedHome(home, work) {
				seedSkill(join(home, ".config/kimchi/harness/skills"), "home-setup-skill")
				seedSkill(join(work, "client-skills"), "client-setup-skill")
				writeFileSync(join(work, "AGENTS.md"), "project-context-for-setup-test")
				writeFileSync(join(work, "client-prompt.txt"), "file-contents-must-stay-out-of-the-prompt")
			},
		})
		cwd = fixture.workDir
	}, STARTUP_TIMEOUT_MS)
	afterEach(async () => {
		await fixture?.stop()
	})

	async function systemFor(id: string) {
		expect((await prompt(fixture, id, "Say hello")).stopReason).toBe("end_turn")
		const body = latestAgentChatRequest(fixture.fake.requests)?.body as {
			messages: { role: string; content: string }[]
			tools: { function: { name: string } }[]
		}
		return {
			text: body.messages
				.filter((m) => m.role === "system" || m.role === "developer")
				.map((m) => m.content)
				.join("\n"),
			tools: body.tools.map((tool) => tool.function.name),
		}
	}

	it("keeps literal prompts, skill roots, context and tools separate for sibling sessions and after a refresh", async () => {
		expect(fixture.initializeResponse.agentCapabilities?.sessionCapabilities?.systemPrompt).toEqual({
			mode: { override: {} },
		})
		const literal = join(cwd, "client-prompt.txt")
		const scoped = await fixture.conn.request("session/new", {
			cwd,
			mcpServers: [],
			systemPrompt: setup(literal),
			_meta: resources,
		})
		const sibling = await fixture.conn.request("session/new", {
			cwd,
			mcpServers: [],
			systemPrompt: {
				mode: "append",
				content: [
					{ type: "text", text: "sibling-first" },
					{ type: "text", text: "sibling-second" },
				],
			},
		})
		const names = await waitFor(
			() => commandNames(fixture, scoped.sessionId),
			(commands) => commands.includes("skill:client-setup-skill"),
		)
		expect(names).not.toContain("skill:home-setup-skill")
		const first = await systemFor(scoped.sessionId)
		expect(first.text).toContain(literal)
		expect(first.text).not.toContain("file-contents-must-stay-out-of-the-prompt")
		expect(first.text).not.toContain("You are Kimchi")
		expect(first.text).not.toContain("project-context-for-setup-test")
		expect(first.tools).not.toContain("skill_view")
		const other = await systemFor(sibling.sessionId)
		expect(other.text).toContain("sibling-first\n\nsibling-second")
		expect(other.text).toContain("You are Kimchi")
		expect(other.text).toContain("project-context-for-setup-test")
		expect(other.text).toContain("home-setup-skill")
		expect(other.text).not.toContain("client-setup-skill")
		expect(other.tools).toContain("skill_view")

		seedSkill(join(cwd, "client-skills"), "uploaded-stage-skill")
		await waitFor(
			() => commandNames(fixture, scoped.sessionId),
			(commands) => commands.includes("skill:uploaded-stage-skill"),
		)
		expect(commandNames(fixture, sibling.sessionId)).not.toContain("skill:uploaded-stage-skill")
		expect((await systemFor(scoped.sessionId)).text).toContain("uploaded-stage-skill")
	}, 45_000)

	it("accepts native prompts on live reattach, cold resume, and fork", async () => {
		const created = await fixture.conn.request("session/new", {
			cwd,
			mcpServers: [],
			systemPrompt: setup("initial-native-prompt"),
		})
		expect((await systemFor(created.sessionId)).text).toContain("initial-native-prompt")
		const ref = { cwd, mcpServers: [], sessionId: created.sessionId }
		await fixture.conn.request("session/load", { ...ref, systemPrompt: setup("updated-native-prompt") })
		const changed = await systemFor(created.sessionId)
		expect(changed.text).toContain("updated-native-prompt")
		expect(changed.text).not.toContain("initial-native-prompt")
		await fixture.conn.request("session/close", { sessionId: created.sessionId })
		await fixture.conn.request("session/resume", {
			...ref,
			systemPrompt: setup("resumed-native-prompt"),
			_meta: resources,
		})
		expect((await systemFor(created.sessionId)).text).toContain("resumed-native-prompt")
		const fork = await fixture.conn.request("session/fork", {
			...ref,
			systemPrompt: setup("fork-native-prompt"),
			_meta: resources,
		})
		const forkPrompt = await systemFor(fork.sessionId)
		expect(forkPrompt.text).toContain("fork-native-prompt")
		expect(forkPrompt.text).not.toContain("resumed-native-prompt")
		expect(forkPrompt.text).toContain("client-setup-skill")
	}, 45_000)

	it("rejects unsupported prompt modes, unsupported blocks and invalid resource options", async () => {
		for (const params of [
			{ systemPrompt: { ...setup("x"), mode: "unknown" } },
			{ systemPrompt: { mode: "append", content: [] } },
			{ systemPrompt: { mode: "append", content: [{ type: "image" as const, mimeType: "image/png", data: "AAAA" }] } },
			{ _meta: { "kimchi.dev": { noSkills: "true" } } },
			{ _meta: { "kimchi.dev": { additionalSkillPaths: [""] } } },
		]) {
			await expect(fixture.conn.request("session/new", { cwd, mcpServers: [], ...params })).rejects.toMatchObject({
				code: -32602,
			})
		}
	})
})
