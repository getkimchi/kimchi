import { cpSync, existsSync, lstatSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { BearerCredentials } from "../../../auth/gateway-credentials.js"
import { readJson } from "../../../config/json.js"
import { getAgentConfigDir } from "../../../config.js"
import { SANDBOX_HOME, SANDBOX_USER } from "./constants.js"
import { filterPackagesForRemote } from "./local-packages.js"
import { formatRsyncFailure, runRsync } from "./rsync-runner.js"

/** Allowlist — only these transfer. --files-from is case-sensitive, so a
 * hypothetical Auth.json can't bypass this the way it would a lowercase
 * denylist. New secret files are safe by default.
 *
 * NOTE: models.json may carry provider `apiKey` fields. Syncing it verbatim
 * is an accepted trade-off: those keys land on the remote sandbox the user
 * owns. auth.json / mcp.json (OAuth + MCP tokens) stay excluded. */
export const HARNESS_CONFIG_ALLOWLIST: readonly string[] = [
	"settings.json",
	"keybindings.json",
	// Trailing slash is load-bearing: in --files-from mode, a bare `themes`
	// entry transfers as an EMPTY directory while rsync still exits 0 —
	// the remote gets no theme files at all and the session falls back
	// with "Failed to load theme". Verified on GNU rsync 3.5 (Linux) and
	// macOS openrsync — both need `themes/` to recurse.
	"themes/",
	"models.json",
]

/** Remote destination for harness config: ~/.config/kimchi/harness/ (derived from SANDBOX_HOME). */
export const REMOTE_HARNESS_CONFIG_DIR = `${SANDBOX_HOME}/.config/kimchi/harness`

export interface ProvisionHarnessConfigResult {
	ok: boolean
	error?: string
	/** Local package sources left out of the remote settings. Always set on success. */
	omittedLocalPackages?: string[]
}

interface PreparedHarnessConfig {
	sourceDir: string
	omittedLocalPackages: string[]
	cleanup(): void
}

/**
 * Returns the directory to rsync. The original config dir is used unless
 * settings.json lists packages that must not reach the remote copy. Then an
 * allowlisted temporary copy holds sanitized settings. Unreadable or
 * malformed settings keep the old behavior (copy as is).
 */
function prepareHarnessConfig(localConfigDir: string): PreparedHarnessConfig {
	const original: PreparedHarnessConfig = {
		sourceDir: localConfigDir,
		omittedLocalPackages: [],
		cleanup: () => {},
	}
	const settingsPath = join(localConfigDir, "settings.json")
	if (!existsSync(settingsPath)) return original

	let filtered: ReturnType<typeof filterPackagesForRemote>
	try {
		filtered = filterPackagesForRemote(readJson(settingsPath))
	} catch {
		return original
	}
	if (!filtered.changed) return original

	const tempDir = mkdtempSync(join(tmpdir(), "kimchi-harness-config-"))
	const cleanup = () => {
		try {
			rmSync(tempDir, { recursive: true, force: true })
		} catch {
			// Cleanup failure must not mask the primary result.
		}
	}
	try {
		for (const entry of HARNESS_CONFIG_ALLOWLIST) {
			const name = entry.replace(/\/$/, "")
			if (name === "settings.json") continue
			const from = join(localConfigDir, name)
			if (existsSync(from)) {
				cpSync(from, join(tempDir, name), {
					recursive: true,
					preserveTimestamps: true,
					verbatimSymlinks: true,
				})
				restoreDirectoryTimes(from, join(tempDir, name))
			}
		}
		writeFileSync(join(tempDir, "settings.json"), `${JSON.stringify(filtered.settings, null, 2)}\n`)
	} catch (err) {
		cleanup()
		throw err
	}
	return { sourceDir: tempDir, omittedLocalPackages: filtered.localSources, cleanup }
}

// cpSync's preserveTimestamps keeps file times only on Linux, so set directory
// times here. Children go first because writing them changes the parent's mtime.
function restoreDirectoryTimes(from: string, to: string): void {
	const stat = lstatSync(from)
	if (!stat.isDirectory()) return
	for (const child of readdirSync(from)) restoreDirectoryTimes(join(from, child), join(to, child))
	utimesSync(to, stat.atime, stat.mtime)
}

/**
 * Sync the user's harness config (~/.config/kimchi/harness/) to the remote
 * sandbox. Only allowlisted files transfer (settings.json, keybindings.json,
 * themes/, models.json). auth.json and mcp.json (OAuth + MCP tokens) and any
 * future secret file are implicitly excluded. models.json may carry provider
 * apiKey fields — see HARNESS_CONFIG_ALLOWLIST note.
 *
 * Runs with deleteExtraneous=false so remote-only files (auth.json, mcp.json
 * created by the remote) are preserved — we overwrite synced files but don't
 * wipe the remote's own state.
 *
 * Failures are non-fatal: the caller decides whether to warn or refuse.
 * On abort (signal already aborted), re-throws so the caller's cancellation
 * path handles it.
 */
export async function provisionHarnessConfig(args: {
	remoteHost: string
	credentials: BearerCredentials
	signal?: AbortSignal
}): Promise<ProvisionHarnessConfigResult> {
	let prepared: PreparedHarnessConfig
	try {
		prepared = prepareHarnessConfig(getAgentConfigDir())
	} catch (err) {
		return { ok: false, error: err instanceof Error ? err.message : String(err) }
	}
	try {
		await runRsync({
			// Trailing slash is load-bearing: without it rsync copies the `harness`
			// directory *into* the remote `harness` dir (which mkdir just created),
			// nesting it as .../harness/harness/settings.json instead of
			// .../harness/settings.json. The trailing slash copies the dir's
			// *contents* into the dest.
			localPath: `${prepared.sourceDir}/`,
			remotePath: REMOTE_HARNESS_CONFIG_DIR,
			isSourceDirectory: true,
			remoteHost: args.remoteHost,
			remoteUser: SANDBOX_USER,
			credentials: args.credentials,
			filesFrom: [...HARNESS_CONFIG_ALLOWLIST],
			deleteExtraneous: false,
			signal: args.signal,
		})
		return { ok: true, omittedLocalPackages: prepared.omittedLocalPackages }
	} catch (err) {
		if (args.signal?.aborted) throw err
		return { ok: false, error: formatRsyncFailure(err) }
	} finally {
		prepared.cleanup()
	}
}
