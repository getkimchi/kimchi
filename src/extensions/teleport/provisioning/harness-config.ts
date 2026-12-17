import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { BearerCredentials } from "../../../auth/gateway-credentials.js"
import { getAgentConfigDir } from "../../../config.js"
import { SANDBOX_HOME, SANDBOX_USER } from "./constants.js"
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
	/** One aggregate notice for local packages omitted from the transferred settings. */
	warning?: string
}

const KIMCHICTL_PACKAGE = "npm:@kimchi-dev/kimchictl"
const NON_LOCAL_PACKAGE_PREFIXES = ["npm:", "git:", "github:", "http:", "https:", "ssh:", "builtin:"]

function packageSource(entry: unknown): string | undefined {
	if (typeof entry === "string") return entry
	if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return undefined
	const source = (entry as { source?: unknown }).source
	return typeof source === "string" ? source : undefined
}

/** Match Pi's package-source rule: known registry/remote prefixes are non-local; everything else is a path. */
function isLocalPackage(source: string): boolean {
	const trimmed = source.trim()
	return !NON_LOCAL_PACKAGE_PREFIXES.some((prefix) => trimmed.startsWith(prefix))
}

function isKimchictlPackage(source: string): boolean {
	const trimmed = source.trim()
	return trimmed === KIMCHICTL_PACKAGE || trimmed.startsWith(`${KIMCHICTL_PACKAGE}@`)
}

interface FilteredSettings {
	contents: string
	warning?: string
}

/** Returns undefined when today's byte-for-byte rsync path should be used. */
async function filterSettings(settingsPath: string): Promise<FilteredSettings | undefined> {
	let settings: unknown
	try {
		settings = JSON.parse((await readFile(settingsPath, "utf8")).replace(/^\uFEFF/, ""))
	} catch {
		// Missing and malformed settings have always been rsync's concern, not a
		// reason to reject provisioning before the transfer starts.
		return undefined
	}
	if (typeof settings !== "object" || settings === null || Array.isArray(settings)) return undefined
	const packages = (settings as { packages?: unknown }).packages
	if (!Array.isArray(packages)) return undefined

	const localPackages: string[] = []
	const kept = packages.filter((entry) => {
		const source = packageSource(entry)
		if (source === undefined) return true
		if (isKimchictlPackage(source)) return false
		if (!isLocalPackage(source)) return true
		localPackages.push(source)
		return false
	})
	if (kept.length === packages.length) return undefined

	return {
		contents: `${JSON.stringify({ ...settings, packages: kept }, null, 2)}\n`,
		warning:
			localPackages.length > 0
				? `Local packages are not available in a remote workspace and were not copied: ${localPackages.join(", ")}.`
				: undefined,
	}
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
	const localConfigDir = getAgentConfigDir()
	try {
		const filtered = await filterSettings(join(localConfigDir, "settings.json"))
		const rsyncArgs = {
			remotePath: REMOTE_HARNESS_CONFIG_DIR,
			remoteHost: args.remoteHost,
			remoteUser: SANDBOX_USER,
			credentials: args.credentials,
			deleteExtraneous: false,
			signal: args.signal,
		}
		if (!filtered) {
			await runRsync({
				...rsyncArgs,
				// Trailing slash is load-bearing: without it rsync copies the `harness`
				// directory *into* the remote `harness` dir (which mkdir just created),
				// nesting it as .../harness/harness/settings.json instead of
				// .../harness/settings.json. The trailing slash copies the dir's
				// *contents* into the dest.
				localPath: `${localConfigDir}/`,
				isSourceDirectory: true,
				filesFrom: [...HARNESS_CONFIG_ALLOWLIST],
			})
			return { ok: true }
		}

		const stagingDir = await mkdtemp(join(tmpdir(), "kimchi-harness-config-"))
		try {
			const stagedSettings = join(stagingDir, "settings.json")
			await writeFile(stagedSettings, filtered.contents, "utf8")
			await runRsync({
				...rsyncArgs,
				localPath: `${localConfigDir}/`,
				isSourceDirectory: true,
				filesFrom: HARNESS_CONFIG_ALLOWLIST.filter((entry) => entry !== "settings.json"),
			})
			await runRsync({ ...rsyncArgs, localPath: stagedSettings, isSourceDirectory: false })
		} finally {
			await rm(stagingDir, { recursive: true, force: true })
		}
		return { ok: true, warning: filtered.warning }
	} catch (err) {
		if (args.signal?.aborted) throw err
		return { ok: false, error: formatRsyncFailure(err) }
	}
}
