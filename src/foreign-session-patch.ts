import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { AgentSessionRuntime, SessionManager } from "@earendil-works/pi-coding-agent"
import { getParsedCliArgs } from "./cli-args.js"
import {
	neutralizeLoadedUserYoloEntries,
	neutralizeUserYoloPermissionEntries,
	readSessionLogId,
	recordForeignForkSanitization,
	takeForeignForkSanitizationCount,
} from "./extensions/permissions/foreign-session-log.js"
import {
	getLaunchSessionRestoreOrigin,
	isForeignSession,
	isManagedSessionFile,
	isSessionLaunchFinished,
	markCleanedCopy,
	runAsSessionImport,
} from "./extensions/permissions/session-restore-origin.js"

const patchMarker = Symbol("kimchiForeignSessionPatch")
type Patched<T> = T & { [patchMarker]?: true }
type ForkFrom = typeof SessionManager.forkFrom
type CreateBranchedSession = SessionManager["createBranchedSession"]
type ImportFromJsonl = AgentSessionRuntime["importFromJsonl"]
type RuntimeFork = AgentSessionRuntime["fork"]

// When the saved folder is missing, upstream fails the import and may then offer
// to fork the same path. Keep the path so that fork is also treated as foreign.
let unfinishedImportPath: string | undefined

let foreignForkActive = false

export function installForeignSessionPatches(): void {
	installForkFromPatch()
	installImportPatch()
	installRuntimeForkPatch()
	installBranchPatch()
}

/** Expand the path forms that upstream accepts for `/import`. */
function resolveImportPath(inputPath: string): string {
	if (inputPath.startsWith("~/")) return join(homedir(), inputPath.slice(2))
	if (inputPath.startsWith("file://")) return fileURLToPath(inputPath)
	return resolve(inputPath)
}

function installImportPatch(): void {
	const original = AgentSessionRuntime.prototype.importFromJsonl as Patched<ImportFromJsonl>
	if (original[patchMarker]) return

	const patched: Patched<ImportFromJsonl> = async function (this: AgentSessionRuntime, inputPath, cwdOverride) {
		unfinishedImportPath = inputPath
		const sourcePath = resolveImportPath(inputPath)
		const isStored = dirname(sourcePath) === resolve(this.session.sessionManager.getSessionDir())
		// Upstream opens a stored file in place, and it must not be rewritten. A path that
		// only upstream can resolve cannot be cleaned here. Such sessions stay foreign.
		const result =
			isStored || !existsSync(sourcePath)
				? await runAsSessionImport(() => original.call(this, inputPath, cwdOverride))
				: await importCleanedCopy(sourcePath, (copyPath) => original.call(this, copyPath, cwdOverride))
		unfinishedImportPath = undefined
		return result
	}
	patched[patchMarker] = true
	AgentSessionRuntime.prototype.importFromJsonl = patched
}

async function importCleanedCopy<T>(sourcePath: string, run: (copyPath: string) => Promise<T>): Promise<T> {
	const tempDir = mkdtempSync(join(tmpdir(), "kimchi-import-"))
	let sessionId: string | undefined
	try {
		// Upstream names the stored session after this file.
		const copyPath = join(tempDir, basename(sourcePath))
		copyFileSync(sourcePath, copyPath)
		const count = neutralizeUserYoloPermissionEntries(copyPath, { keepMalformedLines: true })
		if (count > 0) {
			sessionId = readSessionLogId(copyPath)
			if (sessionId) recordForeignForkSanitization(sessionId, count)
		}
		return await run(copyPath)
	} finally {
		// A cancelled import must not leave its notice for a later session.
		if (sessionId) takeForeignForkSanitizationCount(sessionId)
		rmSync(tempDir, { recursive: true, force: true })
	}
}

function installRuntimeForkPatch(): void {
	const original = AgentSessionRuntime.prototype.fork as Patched<RuntimeFork>
	if (original[patchMarker]) return

	const patched: Patched<RuntimeFork> = async function (this: AgentSessionRuntime, entryId, options) {
		if (!isForeignSession(this.session.sessionManager)) return original.call(this, entryId, options)
		foreignForkActive = true
		try {
			return await original.call(this, entryId, options)
		} finally {
			foreignForkActive = false
		}
	}
	patched[patchMarker] = true
	AgentSessionRuntime.prototype.fork = patched
}

// The safe mode is recorded at the end of a foreign log, so a fork from an
// earlier message would keep only the yolo entry. Clean the branch in memory
// before upstream writes it to a new file.
function installBranchPatch(): void {
	const original = SessionManager.prototype.createBranchedSession as Patched<CreateBranchedSession>
	if (original[patchMarker]) return

	const patched: Patched<CreateBranchedSession> = function (this: SessionManager, leafId) {
		if (!foreignForkActive) return original.call(this, leafId)
		const count = neutralizeLoadedUserYoloEntries(this.getBranch(leafId))
		const branchPath = original.call(this, leafId)
		recordForeignForkSanitization(this.getSessionId(), count)
		return branchPath
	}
	patched[patchMarker] = true
	SessionManager.prototype.createBranchedSession = patched
}

function installForkFromPatch(): void {
	const original = SessionManager.forkFrom as Patched<ForkFrom>
	if (original[patchMarker]) return
	const launchOrigin = getLaunchSessionRestoreOrigin(getParsedCliArgs().options)

	const patched: Patched<ForkFrom> = (sourcePath, targetCwd, sessionDir, options) => {
		const forked = original(sourcePath, targetCwd, sessionDir, options)
		const isImportFork = sourcePath === unfinishedImportPath
		if (isImportFork) unfinishedImportPath = undefined
		// A fork during launch can only come from the launch arguments.
		const isForeignSource = isSessionLaunchFinished() ? !isManagedSessionFile(sourcePath) : launchOrigin === "foreign"
		if (!isImportFork && !isForeignSource) return forked

		const copyPath = forked.getSessionFile()
		if (!copyPath) throw new Error("Forked foreign session has no session file")

		try {
			const count = neutralizeUserYoloPermissionEntries(copyPath)
			if (count === 0) {
				markCleanedCopy(forked)
				return forked
			}
			// The forked manager still holds the original entries in memory.
			const reopened = SessionManager.open(copyPath)
			markCleanedCopy(reopened)
			recordForeignForkSanitization(reopened.getSessionId(), count)
			return reopened
		} catch (error) {
			// forkFrom created this destination; never delete the explicit source.
			if (resolve(copyPath) !== resolve(sourcePath)) rmSync(copyPath, { force: true })
			throw error
		}
	}
	patched[patchMarker] = true
	SessionManager.forkFrom = patched
}
