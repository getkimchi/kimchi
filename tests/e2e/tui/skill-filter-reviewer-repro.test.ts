import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "@microsoft/tui-test"
import { fullText, waitForText } from "./support/assertions.js"
import { harnessSettingsPath, REPO_ROOT, runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"

test.use(TUI_TEST_CONFIG)

const marker = "REX_SESSION_BODY_MARKER_9f1c"
const stub = `---\nname: rex\ndescription: Use the rex CLI.\nmetadata:\n  rex-stub: "2"\n---\n${marker}\nRun rex __internal skill --feature-session-naming=false.\n`
const response = "FAKE_MODEL_REPLY_9f1c"

// Temporary reproduction for PR #1983 reviewer report, in the built TUI.
for (const projectNative of [true, false]) {
	test(`rex /skill reproduction with project native = ${projectNative}`, async ({ terminal }) => {
		const out = join(REPO_ROOT, ".kimchi", "docs", "rex-session-repro", String(projectNative))
		mkdirSync(out, { recursive: true })
		await runKimchiSession(
			terminal,
			{
				artifactName: `skill-filter-reviewer-repro-${projectNative}`,
				responses: [{ stream: [response] }],
				extraArgs: ["--extension", join(out, "repro-extension.ts")],
				seedHome: (homeDir, workDir) => {
					writeFileSync(harnessSettingsPath(homeDir), JSON.stringify({ skills: ["-skills/rex"] }))
					mkdirSync(join(workDir, ".config", "kimchi", "harness"), { recursive: true })
					writeFileSync(join(workDir, ".config", "kimchi", "harness", "settings.json"), JSON.stringify({ skills: [] }))
					for (const parent of [
						join(homeDir, ".agents", "skills"),
						...(projectNative ? [join(workDir, ".agents", "skills")] : []),
						join(workDir, ".claude", "skills"),
					]) {
						mkdirSync(join(parent, "rex"), { recursive: true })
						writeFileSync(join(parent, "rex", "SKILL.md"), stub)
					}
					for (const path of [
						harnessSettingsPath(homeDir),
						join(workDir, ".config", "kimchi", "harness", "settings.json"),
					]) {
						if (!existsSync(path)) throw new Error(`missing settings artifact: ${path}`)
					}
					writeFileSync(
						join(out, "repro-extension.ts"),
						`import { appendFileSync } from "node:fs"\nimport { getClaudeCodeSkillResourcePaths } from ${JSON.stringify(join(REPO_ROOT, "src", "extensions", "claude-code-skills", "definition.ts"))}\nimport { loadEnabledNativeSkillPaths } from ${JSON.stringify(join(REPO_ROOT, "src", "extensions", "claude-code-skills", "enabled-natives.ts"))}\nexport default function(pi) { pi.on("resources_discover", async (event) => { const settings = pi.getSettings().skills; const enabledNativeSkillPaths = await loadEnabledNativeSkillPaths(event.cwd); const candidateOptions = { skipNativeDuplicates: true, enabledNativeSkillPaths }; appendFileSync(process.env.KIMCHI_REPRO_LOG_PATH, JSON.stringify({ event, mergedSkillSettings: settings, enabledNativeSkillPaths, candidateOptions, contributions: getClaudeCodeSkillResourcePaths(event.cwd, candidateOptions) }) + "\\n") }) }\n`,
					)
					// Exercise the real bundled feature extension; its resource toggle
					// defaults off, so leaving it false would test registration only.
					return {
						env: {
							KIMCHI_REPRO_LOG_PATH: join(out, "discovery.jsonl"),
							KIMCHI_ENABLE_RESOURCES: "extensions.claude-code-skills",
						},
					}
				},
			},
			async () => {
				terminal.write("/skill:rex")
				await new Promise((resolve) => setTimeout(resolve, 1000))
				writeFileSync(join(out, "01-command-menu.txt"), fullText(terminal))
				terminal.submit()
				await waitForText(terminal, response, { full: true, timeoutMs: 10000 }).catch(() => {})
				writeFileSync(join(out, "02-after-invocation.txt"), fullText(terminal))
				if (existsSync(join(out, "discovery.jsonl"))) {
					writeFileSync(join(out, "discovery.txt"), readFileSync(join(out, "discovery.jsonl"), "utf-8"))
				}
			},
		)
		const text = fullText(terminal)
		expect(text).toContain("[skill] rex")
		console.log(
			`REPRO_RESULT projectNative=${projectNative} bodyMarker=${text.includes(marker)} textLength=${text.length} artifacts=${out}`,
		)
	})
}
