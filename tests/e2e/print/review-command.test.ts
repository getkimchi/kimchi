import { execFile } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { BINARY_PATH, createKimchiFixture, type KimchiFixture, PACKAGE_DIR } from "../tui/support/kimchi-fixture.js"
import { git, REVIEW_VALUE_FILE, reviewResponseScripts, seedReviewRepository } from "../tui/support/review-fixture.js"

interface PrintResult {
	code: number
	stdout: string
	stderr: string
}

describe("print review command", () => {
	let fixture: KimchiFixture | undefined

	beforeEach(async () => {
		fixture = await createKimchiFixture({
			gitInit: false,
			responses: reviewResponseScripts(),
			seedHome: (_homeDir, workDir) => {
				seedReviewRepository(workDir)
				git(workDir, "checkout", "-b", "feat/x")
				writeFileSync(
					join(workDir, REVIEW_VALUE_FILE),
					"export const value = 1\nexport const changed = true\nexport const additional = true\n",
				)
				git(workDir, "add", REVIEW_VALUE_FILE)
				git(workDir, "commit", "-m", "feature change")
			},
			extraArgs: ["--yolo", "--no-approve"],
		})
	})

	afterEach(async () => {
		await fixture?.stop()
		fixture = undefined
	})

	async function runPrint(mode: "text" | "json", prompt: string, review = false): Promise<PrintResult> {
		if (!fixture) throw new Error("Print fixture is not initialized")
		const activeFixture = fixture
		const args = [
			"-p",
			...(activeFixture.initialModel === false
				? []
				: ["--provider", activeFixture.providerId, "--model", activeFixture.initialModel]),
			...(review ? ["--review"] : []),
			"--yolo",
			"--no-approve",
			"--plan=false",
			...(mode === "json" ? ["--mode", "json"] : []),
			prompt,
		]
		const { code, stdout, stderr } = await new Promise<PrintResult>((resolve, reject) => {
			const child = execFile(
				BINARY_PATH,
				args,
				{
					cwd: activeFixture.workDir,
					timeout: 90_000,
					maxBuffer: 16 * 1024 * 1024,
					env: {
						...process.env,
						HOME: activeFixture.homeDir,
						KIMCHI_PARENT_SESSION_ID: "",
						KIMCHI_CODING_AGENT_DIR: "",
						PI_PACKAGE_DIR: PACKAGE_DIR,
						KIMCHI_TEST_HARNESS: "1",
						KIMCHI_REMOTE_ENDPOINT: activeFixture.fake.baseUrl,
						KIMCHI_PERMISSIONS: "yolo",
						KIMCHI_NO_UPDATE_CHECK: "1",
						KIMCHI_REMOTE_RUN: "0",
						KIMCHI_ENABLE_RESOURCES: "",
						KIMCHI_E2E_STATIC_TODO_SPINNER: "1",
						TERM: "xterm-256color",
					},
				},
				(error, stdout, stderr) => {
					if (error && typeof error.code !== "number") {
						reject(new Error(`${error.message}\nstdout:\n${stdout}\nstderr:\n${stderr}`))
						return
					}
					resolve({
						code: error && typeof error.code === "number" ? error.code : 0,
						stdout,
						stderr,
					})
				},
			)
			child.stdin?.end()
		})
		return { code, stdout, stderr }
	}

	it("selects an ahead branch for bare --review in text mode", async () => {
		const result = await runPrint("text", "/review --lens spec --concurrency 1", true)
		expect(result.code).toBe(0)
		expect(result.stderr).toContain("Reviewing branch feat/x against main.")
		expect(result.stdout).toContain("Review complete: 0 final findings.")
	}, 120_000)

	it.each([
		"text",
		"json",
	] as const)("returns explicit syntax for generated-output-only bare input in %s mode", async (mode) => {
		if (!fixture) throw new Error("Print fixture is not initialized")
		git(fixture.workDir, "checkout", "main")
		const output = join(fixture.workDir, ".kimchi", "review-output", "runs", "old", "state")
		mkdirSync(output, { recursive: true })
		writeFileSync(join(output, "panel.json"), "{}\n")

		const result = await runPrint(mode, "/review", true)
		expect(result.code).toBe(1)
		expect(result.stderr).toContain("Choose an explicit review target:")
		expect(result.stderr).toContain("/review working-tree [--fetch]")
		expect(result.stdout).not.toContain("Review complete:")
		if (mode === "json") {
			for (const line of result.stdout.split("\n").filter(Boolean)) expect(() => JSON.parse(line)).not.toThrow()
		}
	}, 120_000)

	it.each(["text", "json"] as const)("requires --review for a branch review in %s mode", async (mode) => {
		const result = await runPrint(mode, "/review branch feat/x --base main --lens spec --concurrency 1")
		expect(result.code).toBe(1)
		expect(result.stderr).toContain(
			"Print-mode /review requires --review. Pass --review to enable review mode and its output protocol.",
		)
		if (mode === "json") {
			for (const line of result.stdout.split("\n").filter(Boolean)) expect(() => JSON.parse(line)).not.toThrow()
		}
	}, 120_000)

	it.each([
		"text",
		"json",
	] as const)("reports the required review mode for invalid arguments in %s mode", async (mode) => {
		const result = await runPrint(mode, "/review --bogus")
		expect(result.code).toBe(1)
		expect(result.stderr).toContain(
			"Print-mode /review requires --review. Pass --review to enable review mode and its output protocol.",
		)
		if (mode === "json") {
			for (const line of result.stdout.split("\n").filter(Boolean)) expect(() => JSON.parse(line)).not.toThrow()
		}
	}, 120_000)
})
