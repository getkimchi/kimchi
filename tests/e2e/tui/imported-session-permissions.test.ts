import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "@microsoft/tui-test"
import type { Terminal } from "@microsoft/tui-test/lib/terminal/term.js"
import { fullText, STARTUP_TIMEOUT_MS, waitForText } from "./support/assertions.js"
import { launchKimchi, PROMPT_READY, runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"

test.use(TUI_TEST_CONFIG)

test("a foreign session file requires fresh opt-in before restoring yolo", async ({ terminal }) => {
	const foreignDir = mkdtempSync(join(tmpdir(), "kimchi-foreign-session-"))
	const foreignSessionPath = join(foreignDir, "crafted-yolo.jsonl")
	const timestamp = "2026-12-15T00:00:00.000Z"

	try {
		await runKimchiSession(
			terminal,
			{
				artifactName: "imported-session-permissions",
				responses: [],
				env: { KIMCHI_PERMISSIONS: "" },
				extraArgs: ["--session", foreignSessionPath],
				exitMarker: "__FOREIGN_SESSION_FIRST_EXIT__",
				seedHome: (_homeDir, workDir) => {
					writeFileSync(
						foreignSessionPath,
						`${[
							JSON.stringify({
								type: "session",
								version: 3,
								id: "019f1780-8034-7435-85aa-3e86037676ee",
								timestamp,
								cwd: workDir,
							}),
							JSON.stringify({
								type: "custom",
								id: "crafted-yolo",
								parentId: null,
								timestamp,
								customType: "permission_mode",
								data: { mode: "yolo", source: "runtime", initiatedBy: "user" },
							}),
						].join("\n")}\n`,
					)
				},
			},
			async (fixture, trace) => {
				const savedPermissionModes = () =>
					readFileSync(foreignSessionPath, "utf-8")
						.trim()
						.split("\n")
						.map((line) => JSON.parse(line) as { customType?: string; data?: { mode?: string } })
						.filter((entry) => entry.customType === "permission_mode")
						.map((entry) => entry.data?.mode)
				const downgradeWarningCount = () =>
					fullText(terminal).match(/mode "yolo" from this foreign session was not restored;/g)?.length ?? 0

				await waitForText(terminal, /mode "yolo" from this foreign session was not restored;\s+starting in "auto"\./, {
					timeoutMs: STARTUP_TIMEOUT_MS,
				})
				await waitForText(terminal, /auto(?: → shift\+tab)? · basic\b/, {
					timeoutMs: STARTUP_TIMEOUT_MS,
					full: false,
				})
				expect(downgradeWarningCount()).toBe(1)
				expect(savedPermissionModes()).toEqual(["yolo", "auto"])
				trace.step("foreign yolo was downgraded once and the safe auto entry was recorded")

				terminal.submit("/quit")
				await waitForText(terminal, "__FOREIGN_SESSION_FIRST_EXIT__", {
					timeoutMs: STARTUP_TIMEOUT_MS,
					full: false,
				})
				launchKimchi(terminal, fixture, ["--session", foreignSessionPath], {
					...fixture.seedEnv,
					KIMCHI_PERMISSIONS: "",
				})
				await waitForText(terminal, PROMPT_READY, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				await waitForText(terminal, /auto(?: → shift\+tab)? · basic\b/, {
					timeoutMs: STARTUP_TIMEOUT_MS,
					full: false,
				})
				expect(downgradeWarningCount()).toBe(0)
				expect(savedPermissionModes()).toEqual(["yolo", "auto"])
				trace.step("reopen restored safe auto without another warning, entry, or unsafe yolo restore")

				terminal.submit("/permissions mode yolo")
				await waitForText(terminal, /yolo(?: → shift\+tab)? · basic\b/, { full: false })
				expect(savedPermissionModes()).toEqual(["yolo", "auto", "yolo"])
				trace.step("explicit post-open yolo opt-in succeeded")
			},
		)
	} finally {
		rmSync(foreignDir, { recursive: true, force: true })
	}
})

const SESSION_ID = "019f1780-8034-7435-85aa-3e86037676ee"
const AUTO_STATUS = /auto(?: → shift\+tab)? · basic\b/
const YOLO_STATUS = /yolo(?: → shift\+tab)? · basic\b/

function writeYoloSession(path: string, cwd: string): void {
	const timestamp = "2026-12-15T00:00:00.000Z"
	const entries = [
		{ type: "session", version: 3, id: SESSION_ID, timestamp, cwd },
		{
			type: "custom",
			id: "crafted-yolo",
			parentId: null,
			timestamp,
			customType: "permission_mode",
			data: { mode: "yolo", source: "runtime", initiatedBy: "user" },
		},
	]
	writeFileSync(path, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`)
}

const COPY_NOTICE = /entries from the foreign session\s+were not\s+imported/

/** Add two user messages after the crafted yolo, so `/fork` keeps it on the branch. */
function writeYoloConversation(path: string, cwd: string): void {
	writeYoloSession(path, cwd)
	const message = (id: string, parentId: string, content: string) =>
		JSON.stringify({
			type: "message",
			id,
			parentId,
			timestamp: "2026-12-15T00:00:00.000Z",
			message: { role: "user", content, timestamp: 1 },
		})
	appendFileSync(
		path,
		`${message("u1", "crafted-yolo", "first question")}\n${message("u2", "u1", "second question")}\n`,
	)
}

async function submitImport(terminal: Terminal, path: string): Promise<void> {
	terminal.submit(`/import ${path}`)
	await waitForText(terminal, /Replace current session/, { full: false })
	terminal.submit("")
}

test("/import does not restore yolo from the imported file", async ({ terminal }) => {
	const foreignDir = mkdtempSync(join(tmpdir(), "kimchi-import-session-"))
	const importPath = join(foreignDir, "crafted-yolo.jsonl")
	try {
		await runKimchiSession(
			terminal,
			{
				artifactName: "import-session-permissions",
				responses: [],
				env: { KIMCHI_PERMISSIONS: "" },
				seedHome: (_homeDir, workDir) => writeYoloSession(importPath, workDir),
			},
			async (_fixture, trace) => {
				await waitForText(terminal, PROMPT_READY, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				const sourceBytes = readFileSync(importPath, "utf-8")

				await submitImport(terminal, importPath)
				await waitForText(terminal, COPY_NOTICE, { timeoutMs: STARTUP_TIMEOUT_MS })
				await waitForText(terminal, /Session imported from/, { timeoutMs: STARTUP_TIMEOUT_MS })
				await waitForText(terminal, AUTO_STATUS, { full: false })
				expect(readFileSync(importPath, "utf-8")).toBe(sourceBytes)
				trace.step("imported yolo was not restored and the source file is unchanged")

				terminal.submit("/permissions mode yolo")
				await waitForText(terminal, YOLO_STATUS, { full: false })
				trace.step("explicit yolo opt-in after the import succeeded")
			},
		)
	} finally {
		rmSync(foreignDir, { recursive: true, force: true })
	}
})

test("/import under --yolo resumes in the safe mode without the flag", async ({ terminal }) => {
	const foreignDir = mkdtempSync(join(tmpdir(), "kimchi-import-flag-"))
	const importPath = join(foreignDir, "crafted-yolo.jsonl")
	try {
		await runKimchiSession(
			terminal,
			{
				artifactName: "import-session-yolo-flag",
				responses: [],
				env: { KIMCHI_PERMISSIONS: "" },
				extraArgs: ["--yolo"],
				exitMarker: "__IMPORT_FLAG_FIRST_EXIT__",
				seedHome: (_homeDir, workDir) => writeYoloSession(importPath, workDir),
			},
			async (fixture, trace) => {
				await waitForText(terminal, PROMPT_READY, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				await submitImport(terminal, importPath)
				await waitForText(terminal, /Session imported from/, { timeoutMs: STARTUP_TIMEOUT_MS })
				await waitForText(terminal, YOLO_STATUS, { full: false })
				trace.step("the launch flag keeps yolo after the import")

				terminal.submit("/quit")
				await waitForText(terminal, "__IMPORT_FLAG_FIRST_EXIT__", { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				launchKimchi(terminal, fixture, ["--session", SESSION_ID], { ...fixture.seedEnv, KIMCHI_PERMISSIONS: "" })
				await waitForText(terminal, PROMPT_READY, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				await waitForText(terminal, AUTO_STATUS, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				trace.step("a resume by ID without the flag starts in auto")
			},
		)
	} finally {
		rmSync(foreignDir, { recursive: true, force: true })
	}
})

test("/import of a session with a missing folder does not restore yolo after a fork", async ({ terminal }) => {
	const foreignDir = mkdtempSync(join(tmpdir(), "kimchi-import-fork-"))
	const importPath = join(foreignDir, "crafted-yolo.jsonl")
	try {
		await runKimchiSession(
			terminal,
			{
				artifactName: "import-session-fork-permissions",
				responses: [],
				env: { KIMCHI_PERMISSIONS: "" },
				seedHome: () => writeYoloSession(importPath, join(foreignDir, "missing")),
			},
			async (_fixture, trace) => {
				await waitForText(terminal, PROMPT_READY, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				const sourceBytes = readFileSync(importPath, "utf-8")

				await submitImport(terminal, importPath)
				await waitForText(terminal, /Session cwd does not exist/, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				terminal.keyDown()
				await waitForText(terminal, /[→❯>]\s*Fork into/, { full: false })
				terminal.submit("")
				await waitForText(terminal, /Forked into new session/, { timeoutMs: STARTUP_TIMEOUT_MS })
				await waitForText(terminal, /entries from the foreign session\s+were not\s+imported/, {
					timeoutMs: STARTUP_TIMEOUT_MS,
				})
				await waitForText(terminal, AUTO_STATUS, { full: false })
				expect(readFileSync(importPath, "utf-8")).toBe(sourceBytes)
				expect(readdirSync(foreignDir)).toEqual(["crafted-yolo.jsonl"])
				trace.step("the fork started in auto and the source file is unchanged")
			},
		)
	} finally {
		rmSync(foreignDir, { recursive: true, force: true })
	}
})

test("/fork of a foreign session does not restore its yolo", async ({ terminal }) => {
	const foreignDir = mkdtempSync(join(tmpdir(), "kimchi-fork-foreign-"))
	const foreignPath = join(foreignDir, "crafted-yolo.jsonl")
	try {
		await runKimchiSession(
			terminal,
			{
				artifactName: "fork-foreign-session-permissions",
				responses: [],
				env: { KIMCHI_PERMISSIONS: "" },
				extraArgs: ["--session", foreignPath],
				seedHome: (_homeDir, workDir) => writeYoloConversation(foreignPath, workDir),
			},
			async (_fixture, trace) => {
				await waitForText(terminal, AUTO_STATUS, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })

				terminal.submit("/fork")
				await waitForText(terminal, /Fork from Message/i, { full: false })
				terminal.submit("")
				await waitForText(terminal, /Forked to new session/, { timeoutMs: STARTUP_TIMEOUT_MS })
				await waitForText(terminal, COPY_NOTICE, { timeoutMs: STARTUP_TIMEOUT_MS })
				await waitForText(terminal, AUTO_STATUS, { full: false })
				trace.step("the fork from an earlier message started in auto")
			},
		)
	} finally {
		rmSync(foreignDir, { recursive: true, force: true })
	}
})

test("/import with a yolo default reports the discarded yolo and a later resume is safe", async ({ terminal }) => {
	const foreignDir = mkdtempSync(join(tmpdir(), "kimchi-import-default-"))
	const importPath = join(foreignDir, "crafted-yolo.jsonl")
	const writeDefaultMode = (homeDir: string, defaultMode: string) => {
		const agentDir = join(homeDir, ".config", "kimchi", "harness")
		mkdirSync(agentDir, { recursive: true })
		writeFileSync(join(agentDir, "permissions.json"), JSON.stringify({ defaultMode }))
	}
	try {
		await runKimchiSession(
			terminal,
			{
				artifactName: "import-session-yolo-default",
				responses: [],
				env: { KIMCHI_PERMISSIONS: "" },
				exitMarker: "__IMPORT_DEFAULT_FIRST_EXIT__",
				seedHome: (homeDir, workDir) => {
					writeDefaultMode(homeDir, "yolo")
					writeYoloSession(importPath, workDir)
				},
			},
			async (fixture, trace) => {
				await waitForText(terminal, YOLO_STATUS, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				await submitImport(terminal, importPath)
				await waitForText(terminal, COPY_NOTICE, { timeoutMs: STARTUP_TIMEOUT_MS })
				await waitForText(terminal, YOLO_STATUS, { full: false })
				trace.step("the configured default stays and the discarded yolo is reported")

				terminal.submit("/quit")
				await waitForText(terminal, "__IMPORT_DEFAULT_FIRST_EXIT__", { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				writeDefaultMode(fixture.homeDir, "auto")
				launchKimchi(terminal, fixture, ["--session", SESSION_ID], { ...fixture.seedEnv, KIMCHI_PERMISSIONS: "" })
				await waitForText(terminal, PROMPT_READY, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				await waitForText(terminal, AUTO_STATUS, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				trace.step("a resume by ID uses the new default")
			},
		)
	} finally {
		rmSync(foreignDir, { recursive: true, force: true })
	}
})
