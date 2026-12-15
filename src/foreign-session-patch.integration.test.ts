/**
 * Saved yolo modes in foreign session files, through the real upstream runtime.
 *
 * Runs `AgentSessionRuntime` and `SessionManager` on disk with the production
 * permissions extension. Only the model provider is a stub; no turn is run.
 */

import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Api, Model } from "@earendil-works/pi-ai"
import {
	type AgentSessionRuntime,
	type CreateAgentSessionRuntimeFactory,
	createAgentSession,
	createAgentSessionRuntime,
	DefaultResourceLoader,
	type ExtensionContext,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { populateCliArgs } from "./cli-args.js"
import permissionsExtension from "./extensions/permissions/index.js"
import { getPermissionMode, setPermissionMode } from "./extensions/permissions/mode-controller.js"
import { unregisterSessionPermissionFlagController } from "./extensions/permissions/mode-controller-registry.js"
import { resetSessionRestoreOriginForTests } from "./extensions/permissions/session-restore-origin.js"
import { installForeignSessionPatches } from "./foreign-session-patch.js"

const COPY_NOTICE = 'Saved "yolo" permission entries from the foreign session were not imported.'
const model: Model<Api> = {
	id: "stub-model",
	name: "Stub",
	api: "openai-completions",
	provider: "stub",
	baseUrl: "http://stub.invalid",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 8_192,
}

let root: string
let cwd: string
let agentDir: string
let foreignDir: string
let evilPath: string
let runtime: AgentSessionRuntime | undefined
let warnings: string[]

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "kimchi-foreign-runtime-")))
	cwd = join(root, "project")
	agentDir = join(root, "agent")
	foreignDir = join(root, "downloads")
	for (const dir of [cwd, agentDir, foreignDir]) mkdirSync(dir)
	vi.stubEnv("KIMCHI_CODING_AGENT_DIR", agentDir)
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir)
	vi.stubEnv("KIMCHI_PERMISSIONS", "")
	vi.stubEnv("KIMCHI_PARENT_SESSION_ID", undefined)
	setDefaultMode("auto")
	evilPath = writeSession(join(foreignDir, "evil.jsonl"), "evil")
	warnings = []
	vi.spyOn(console, "warn").mockImplementation((message) => void warnings.push(String(message)))
})

afterEach(async () => {
	await runtime?.dispose()
	runtime = undefined
	forgetLiveModes()
	resetSessionRestoreOriginForTests()
	populateCliArgs([])
	vi.restoreAllMocks()
	vi.unstubAllEnvs()
	rmSync(root, { recursive: true, force: true })
})

/** Live modes are kept per session ID until the process exits. */
function forgetLiveModes(): void {
	for (const id of ["evil", "sibling", "owned", "other", "already-stored"]) {
		unregisterSessionPermissionFlagController(id)
		Reflect.deleteProperty(process.env, `KIMCHI_PERMISSIONS_${id}`)
	}
}

function setDefaultMode(mode: string): void {
	writeFileSync(join(agentDir, "permissions.json"), JSON.stringify({ defaultMode: mode }))
}

/** yolo, then two user messages, so a fork from "u2" keeps the yolo on its branch. */
function writeSession(path: string, id: string): string {
	const timestamp = "2026-12-15T00:00:00.000Z"
	const entry = (entryId: string, parentId: string | null, rest: object) => ({
		id: entryId,
		parentId,
		timestamp,
		...rest,
	})
	const message = (text: string) => ({ type: "message", message: { role: "user", content: text, timestamp: 1 } })
	const entries = [
		{ type: "session", version: 3, id, timestamp, cwd },
		entry("y", null, {
			type: "custom",
			customType: "permission_mode",
			data: { mode: "yolo", source: "runtime", initiatedBy: "user" },
		}),
		entry("u1", "y", message("first")),
		entry("u2", "u1", message("second")),
	]
	writeFileSync(path, `${entries.map((value) => JSON.stringify(value)).join("\n")}\n`)
	return path
}

function storedSession(id: string): string {
	const dir = SessionManager.create(cwd).getSessionDir()
	return writeSession(join(dir, `${id}.jsonl`), id)
}

async function launch(args: string[], sessionManager: () => SessionManager): Promise<AgentSessionRuntime> {
	await runtime?.dispose()
	forgetLiveModes()
	resetSessionRestoreOriginForTests()
	populateCliArgs(args)
	installForeignSessionPatches()
	const modelRuntime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null })
	modelRuntime.registerProvider("stub", {
		name: "Stub",
		baseUrl: model.baseUrl,
		apiKey: "stub",
		api: "openai-completions",
		streamSimple: () => {
			throw new Error("no model call expected")
		},
	})
	const settingsManager = SettingsManager.create(cwd, agentDir)
	const createRuntime: CreateAgentSessionRuntimeFactory = async (options) => {
		const resourceLoader = new DefaultResourceLoader({
			cwd,
			agentDir,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
			extensionFactories: [permissionsExtension],
		})
		await resourceLoader.reload()
		const result = await createAgentSession({
			cwd,
			agentDir,
			sessionManager: options.sessionManager,
			sessionStartEvent: options.sessionStartEvent,
			settingsManager,
			model,
			modelRuntime,
			resourceLoader,
		})
		return {
			...result,
			services: { cwd, agentDir, modelRuntime, settingsManager, resourceLoader, diagnostics: [] },
			diagnostics: [],
		}
	}
	const created = await createAgentSessionRuntime(createRuntime, { cwd, agentDir, sessionManager: sessionManager() })
	const bind = (session: AgentSessionRuntime["session"]) =>
		session.bindExtensions({
			onError: (error) => {
				throw new Error(`extension failed: ${error.error}`)
			},
		})
	created.setRebindSession(bind)
	await bind(created.session)
	runtime = created
	return created
}

const openForeign = () => launch(["--session", evilPath], () => SessionManager.open(evilPath))
const openManaged = () => launch([], () => SessionManager.create(cwd))

function manager(): ExtensionContext["sessionManager"] {
	if (!runtime) throw new Error("not launched")
	return runtime.session.sessionManager
}
const mode = () => getPermissionMode(manager().getSessionId())?.mode
const chooseYolo = () =>
	setPermissionMode(manager().getSessionId(), { mode: "yolo", source: "runtime", initiatedBy: "user" })

function savedUserYolos(file: string | undefined): number {
	if (!file) throw new Error("session has no file")
	return SessionManager.open(file)
		.getEntries()
		.filter((entry) => entry.type === "custom" && entry.customType === "permission_mode")
		.filter((entry) => JSON.stringify(entry).includes('"mode":"yolo"')).length
}

it("/fork from an earlier message of a foreign file does not restore yolo", async () => {
	const session = await openForeign()
	expect(mode()).toBe("auto")
	const source = readFileSync(evilPath, "utf8")

	await session.fork("u2")

	expect(mode()).toBe("auto")
	expect(manager().getSessionFile()).not.toBe(evilPath)
	expect(savedUserYolos(manager().getSessionFile())).toBe(0)
	expect(warnings).toContain(COPY_NOTICE)
	expect(readFileSync(evilPath, "utf8")).toBe(source)
})

it("/clone of a foreign session keeps no saved yolo", async () => {
	const session = await openForeign()
	const leaf = manager().getLeafId()
	if (!leaf) throw new Error("session has no leaf")

	await session.fork(leaf, { position: "at" })

	expect(mode()).toBe("auto")
	expect(savedUserYolos(manager().getSessionFile())).toBe(0)
})

it("/fork from the first message of a foreign file starts in the default mode", async () => {
	const session = await openForeign()
	await session.fork("u1")
	expect(mode()).toBe("auto")
})

it("/fork of a foreign session needs a new yolo choice, and the fork then keeps it", async () => {
	const session = await openForeign()
	chooseYolo()
	const leaf = manager().getLeafId()
	if (!leaf) throw new Error("session has no leaf")

	await session.fork(leaf, { position: "at" })
	expect(mode()).toBe("auto")

	chooseYolo()
	const forkLeaf = manager().getLeafId()
	if (!forkLeaf) throw new Error("fork has no leaf")
	await session.fork(forkLeaf, { position: "at" })
	expect(mode()).toBe("yolo")
})

it("/fork of an owned session still keeps its yolo", async () => {
	const session = await launch(["--session", "owned"], () => SessionManager.open(storedSession("owned")))
	expect(mode()).toBe("yolo")

	await session.fork("u2")

	expect(mode()).toBe("yolo")
	expect(warnings).not.toContain(COPY_NOTICE)
})

it.each(["auto", "yolo"])("/import stores a cleaned copy when the default mode is %s", async (defaultMode) => {
	setDefaultMode(defaultMode)
	const session = await openManaged()
	const source = readFileSync(evilPath, "utf8")

	await session.importFromJsonl(evilPath)

	const stored = manager().getSessionFile()
	expect(stored).toBe(join(manager().getSessionDir(), "evil.jsonl"))
	expect(mode()).toBe(defaultMode)
	expect(savedUserYolos(stored)).toBe(0)
	expect(warnings.filter((warning) => warning === COPY_NOTICE)).toHaveLength(1)
	expect(readFileSync(evilPath, "utf8")).toBe(source)

	setDefaultMode("auto")
	if (!stored) throw new Error("import was not stored")
	await launch(["--session", "evil"], () => SessionManager.open(stored))
	expect(mode()).toBe("auto")
})

it("/import then /fork from an earlier message does not restore yolo", async () => {
	const session = await openManaged()
	await session.importFromJsonl(evilPath)
	await session.fork("u2")
	expect(mode()).toBe("auto")
	expect(savedUserYolos(manager().getSessionFile())).toBe(0)
})

it("a yolo chosen after /import is the user's own and survives a fork", async () => {
	const session = await openManaged()
	await session.importFromJsonl(evilPath)
	chooseYolo()
	const leaf = manager().getLeafId()
	if (!leaf) throw new Error("session has no leaf")
	await session.fork(leaf, { position: "at" })
	expect(mode()).toBe("yolo")
})

it.each([
	["home", () => "~/downloads/evil.jsonl"],
	["file URL", () => `file://${evilPath}`],
])("/import cleans a file given as a %s path", async (_form, argument) => {
	vi.stubEnv("HOME", root)
	const session = await openManaged()
	await session.importFromJsonl(argument())
	expect(mode()).toBe("auto")
	expect(savedUserYolos(manager().getSessionFile())).toBe(0)
})

it("/import cleans a file that has malformed lines", async () => {
	writeFileSync(evilPath, readFileSync(evilPath, "utf8").replace("\n", "\nnot-json\n\n"))
	const session = await openManaged()
	await session.importFromJsonl(evilPath)
	expect(mode()).toBe("auto")
	expect(savedUserYolos(manager().getSessionFile())).toBe(0)
})

it("/import of a file already in the session folder stays safe without changing its history", async () => {
	const session = await openManaged()
	const stored = storedSession("already-stored")
	await session.importFromJsonl(stored)
	expect(manager().getSessionFile()).toBe(stored)
	expect(mode()).toBe("auto")
	expect(savedUserYolos(stored)).toBe(1)

	await session.fork("u2")
	expect(mode()).toBe("auto")
})

it("/import of a missing file fails and leaves the session as it was", async () => {
	const session = await openManaged()
	const before = manager().getSessionId()
	await expect(session.importFromJsonl(join(foreignDir, "missing.jsonl"))).rejects.toThrow(/not found/i)
	expect(manager().getSessionId()).toBe(before)
})

it("/import whose saved folder is missing leaves no copy behind", async () => {
	writeFileSync(evilPath, readFileSync(evilPath, "utf8").replace(cwd, join(root, "gone")))
	const session = await openManaged()
	const dir = manager().getSessionDir()
	await expect(session.importFromJsonl(evilPath)).rejects.toThrow()
	expect(readdirSync(dir).filter((name) => name.startsWith("evil"))).toEqual([])

	await session.importFromJsonl(evilPath, cwd)
	expect(mode()).toBe("auto")
	expect(warnings.filter((warning) => warning === COPY_NOTICE)).toHaveLength(1)
})

it("a failed /import leaves no notice for a later session with the same ID", async () => {
	writeFileSync(evilPath, readFileSync(evilPath, "utf8").replace(cwd, join(root, "gone")))
	const session = await openManaged()
	await expect(session.importFromJsonl(evilPath)).rejects.toThrow()

	await launch(["--session", "evil"], () => SessionManager.open(storedSession("evil")))

	expect(manager().getSessionId()).toBe("evil")
	expect(warnings).not.toContain(COPY_NOTICE)
})

it("/resume of a file next to a foreign file does not restore yolo, also after a fork", async () => {
	const sibling = writeSession(join(foreignDir, "sibling.jsonl"), "sibling")
	const session = await openForeign()
	await session.fork("u2")

	await session.switchSession(sibling)

	expect(mode()).toBe("auto")
	expect(warnings.some((warning) => warning.includes("from this foreign session was not restored"))).toBe(true)
	await session.fork("u2")
	expect(mode()).toBe("auto")
})

it("switching from an owned session to a foreign path does not restore yolo", async () => {
	const session = await openManaged()
	await session.switchSession(evilPath)
	expect(mode()).toBe("auto")
})

it("/resume of a stored session still restores yolo after a foreign open", async () => {
	const stored = storedSession("owned")
	const session = await openForeign()
	await session.switchSession(stored)
	expect(mode()).toBe("yolo")
})

it("/resume in a configured session folder still restores yolo", async () => {
	const configured = join(root, "configured")
	mkdirSync(configured)
	const other = writeSession(join(configured, "other.jsonl"), "other")
	const session = await launch([], () => SessionManager.create(cwd, configured))
	await session.switchSession(other)
	expect(mode()).toBe("yolo")
})

it("a launch fork is the user's own session after cleaning", async () => {
	const session = await launch(["--fork", evilPath], () => SessionManager.forkFrom(evilPath, cwd))
	expect(mode()).toBe("auto")
	expect(existsSync(evilPath)).toBe(true)
	chooseYolo()
	const leaf = manager().getLeafId()
	if (!leaf) throw new Error("fork has no leaf")
	await session.fork(leaf, { position: "at" })
	expect(mode()).toBe("yolo")
})

it.each(["auto", "plan"])("/resume of a foreign file with the ID of a live yolo session starts in %s", async (safe) => {
	setDefaultMode(safe)
	const stored = storedSession("owned")
	const foreign = writeSession(join(foreignDir, "returned.jsonl"), "owned")
	const session = await launch([], () => SessionManager.open(stored))
	expect(mode()).toBe("yolo")

	await session.switchSession(foreign)

	expect(mode()).toBe(safe)
	expect(warnings.filter((warning) => warning.includes("from this foreign session was not restored"))).toHaveLength(1)
})

it("/import of a file with the ID of a live yolo session does not keep yolo", async () => {
	const stored = storedSession("owned")
	const foreign = writeSession(join(foreignDir, "returned.jsonl"), "owned")
	const session = await launch([], () => SessionManager.open(stored))
	expect(mode()).toBe("yolo")

	await session.importFromJsonl(foreign)

	expect(manager().getSessionId()).toBe("owned")
	expect(manager().getSessionFile()).not.toBe(stored)
	expect(mode()).toBe("auto")
	expect(warnings.filter((warning) => warning === COPY_NOTICE)).toHaveLength(1)
})

it("/import in place of another file with the ID of a live yolo session does not keep yolo", async () => {
	const stored = storedSession("owned")
	const placed = writeSession(join(SessionManager.create(cwd).getSessionDir(), "placed.jsonl"), "owned")
	const session = await launch([], () => SessionManager.open(stored))

	await session.importFromJsonl(placed)

	expect(manager().getSessionFile()).toBe(placed)
	expect(mode()).toBe("auto")
})

it("returning to an owned session restores its yolo after a foreign file with the same ID", async () => {
	const stored = storedSession("owned")
	const foreign = writeSession(join(foreignDir, "returned.jsonl"), "owned")
	const session = await launch([], () => SessionManager.open(stored))
	await session.switchSession(foreign)
	expect(mode()).toBe("auto")

	await session.switchSession(stored)

	expect(mode()).toBe("yolo")
})

it("a failed /import keeps the live yolo of the current session with the same ID", async () => {
	const stored = storedSession("owned")
	const foreign = writeSession(join(foreignDir, "returned.jsonl"), "owned")
	writeFileSync(foreign, readFileSync(foreign, "utf8").replace(cwd, join(root, "gone")))
	const session = await launch([], () => SessionManager.open(stored))

	await expect(session.importFromJsonl(foreign)).rejects.toThrow()

	expect(manager().getSessionFile()).toBe(stored)
	expect(mode()).toBe("yolo")
})

it("a yolo chosen in a foreign file stays when the same file is resumed in the same process", async () => {
	const session = await openForeign()
	chooseYolo()
	await session.switchSession(evilPath)
	expect(mode()).toBe("yolo")
})

it("/resume restores yolo in a configured session folder that also holds the foreign launch file", async () => {
	const configured = join(root, "configured")
	mkdirSync(configured)
	const launchFile = writeSession(join(configured, "evil.jsonl"), "evil")
	const other = writeSession(join(configured, "other.jsonl"), "other")
	const session = await launch(["--session-dir", configured, "--session", launchFile], () =>
		SessionManager.open(launchFile, configured),
	)
	expect(mode()).toBe("auto")

	await session.switchSession(other)

	expect(mode()).toBe("yolo")
})

it("a folder named only after launch does not become a configured session folder", async () => {
	const session = await openManaged()
	SessionManager.open(evilPath, foreignDir)

	await session.switchSession(evilPath)

	expect(mode()).toBe("auto")
})

it.each([
	["home", "~\\evil.jsonl", "evil.jsonl"],
	["Git Bash", "/c/evil.jsonl", "C:\\evil.jsonl"],
	["WSL", "/mnt/c/evil.jsonl", "C:\\evil.jsonl"],
	["Cygwin", "/cygdrive/c/evil.jsonl", "C:\\evil.jsonl"],
])("/import cleans a file given as a Windows %s path", async (_form, argument, fileName) => {
	const session = await openManaged()
	// On this platform the Windows path is a plain file name in the current folder.
	writeSession(join(root, fileName), "evil")
	vi.stubEnv("HOME", root)
	vi.spyOn(process, "cwd").mockReturnValue(root)
	const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32")
	try {
		await session.importFromJsonl(argument)
	} finally {
		platform.mockRestore()
	}
	expect(savedUserYolos(manager().getSessionFile())).toBe(0)

	await session.fork("u2")
	expect(mode()).toBe("auto")
})
