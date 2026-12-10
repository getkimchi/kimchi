/**
 * Remote project identity.
 *
 * The hosted service requires a canonical project id on every lookup (and
 * scopes project facts by it). Its `projectid` package defines the rules:
 * `owner[/group]/name`, at most four segments, `[A-Za-z0-9._-]`, and it
 * explicitly refuses to derive identity from a checkout directory or host
 * data — a harness that has no origin must select its own workspace id.
 *
 * This module is that selection:
 *   1. nearest git root with an `origin` remote → `owner[/group]/name`;
 *   2. nearest git root without an origin → the repository directory name
 *      (the same fallback Local scope resolution uses);
 *   3. no git repository → `local/<machine-hash>/<path-hash>`, derived from
 *      the machine id and the absolute path. The hashes keep the hostname and
 *      filesystem path off the wire while staying stable across restarts.
 *
 * Pure apart from the injectable machine-id/git seams, so the whole matrix is
 * unit-testable.
 */

import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, readFileSync, realpathSync } from "node:fs"
import { hostname } from "node:os"
import { basename, resolve } from "node:path"
import { parseOwnerName, resolveProjectScope, sanitizeScopeId } from "../scope.js"

const PROJECT_SEGMENT_RE = /^[A-Za-z0-9._-]+$/
const MAX_PROJECT_ID_BYTES = 256
const HASH_CHARS = 12

/** First segment for machine-local (non-repository) workspaces. */
export const MACHINE_PROJECT_PREFIX = "local"

export interface RemoteProjectIdDeps {
	/** Nearest git-repo id, or null when `cwd` is not inside a repository. */
	gitProjectId?: (cwd: string) => string | null
	/** Raw machine identifier; hashed before it leaves the process. */
	machineId?: () => string
}

function shortHash(value: string): string {
	return createHash("sha256").update(value).digest("hex").slice(0, HASH_CHARS)
}

/** Validate a candidate against the server's canonical project-id rules. */
export function isValidRemoteProjectId(id: string): boolean {
	if (!id || Buffer.byteLength(id, "utf8") > MAX_PROJECT_ID_BYTES) return false
	const parts = id.split("/")
	if (parts.length < 1 || parts.length > 4) return false
	return parts.every((part) => part.length > 0 && part !== "." && part !== ".." && PROJECT_SEGMENT_RE.test(part))
}

/**
 * Machine identifier: `/etc/machine-id`, the D-Bus copy, macOS
 * `IOPlatformUUID`, then the hostname. Never sent raw — only its hash.
 */
export function readMachineId(): string {
	for (const path of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
		try {
			const value = readFileSync(path, "utf-8").trim()
			if (value) return value
		} catch {
			// try the next source
		}
	}
	try {
		const result = spawnSync("ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], {
			encoding: "utf-8",
			timeout: 3000,
		})
		const match = result.stdout?.match(/"IOPlatformUUID"\s*=\s*"([^"]+)"/)
		if (match?.[1]) return match[1]
	} catch {
		// fall through to hostname
	}
	return hostname()
}

/**
 * Resolve the remote project id for a working directory.
 *
 * Returns null only when the git id is unusable AND no machine identity can
 * be established — never a silent empty string, because the server rejects
 * that on lookup.
 */
export function resolveRemoteProjectId(cwd: string, deps: RemoteProjectIdDeps = {}): string | null {
	// Explicit workspace selector (benchmarks, CI, headless runs). The backend
	// documents this as the harness-selected fallback when there is no origin.
	const override = process.env.KIMCHI_REMOTE_PROJECT_ID?.trim()
	if (override) return isValidRemoteProjectId(override) ? override : null

	const gitProjectId = deps.gitProjectId ?? defaultGitProjectId
	const fromGit = gitProjectId(cwd)
	if (fromGit && isValidRemoteProjectId(fromGit)) return fromGit

	const absolute = safeRealpath(cwd)
	const machine = (deps.machineId ?? readMachineId)().trim()
	if (!machine) return null
	const id = `${MACHINE_PROJECT_PREFIX}/${shortHash(machine)}/${shortHash(absolute)}`
	return isValidRemoteProjectId(id) ? id : null
}

function defaultGitProjectId(cwd: string): string | null {
	// Origin-derived canonical id first (shared across clones/machines).
	const scope = resolveProjectScope(cwd)
	if (scope) return scope.id
	// A git root without a usable origin falls back to its directory name,
	// matching Local scope semantics. resolveProjectScope already implements
	// that fallback, so reaching here means "not a repository".
	return null
}

function safeRealpath(path: string): string {
	const absolute = resolve(path)
	try {
		return existsSync(absolute) ? realpathSync(absolute) : absolute
	} catch {
		return absolute
	}
}

/** Repository-directory-name fallback, exposed for tests and callers. */
export function repoDirectoryId(cwd: string): string | null {
	try {
		const id = sanitizeScopeId(basename(resolve(cwd)))
		return id
	} catch {
		return null
	}
}

/**
 * Opaque scoped project key: `v1_` + base64url(sha256("v1\0" + org + "\0" + canonical)).
 * Mirrors the backend's `projectid.ProjectKey` byte-for-byte. Since backend
 * a1eb9c4 both ingest and lookup accept the canonical owner/name and derive
 * this key server-side; the helper is retained for fixtures and for servers
 * that only accepted the opaque form.
 */
export function remoteProjectKey(organizationId: string, canonicalId: string): string {
	if (!organizationId) throw new Error("organization id is required for the project key")
	if (!isValidRemoteProjectId(canonicalId)) throw new Error(`invalid canonical project id: ${canonicalId}`)
	const digest = createHash("sha256")
		.update("v1\u0000")
		.update(organizationId)
		.update("\u0000")
		.update(canonicalId)
		.digest()
	const key = digest.toString("base64url")
	return `v1_${key}`
}

/** True when a string is a well-formed opaque lookup key. */
export function isValidRemoteProjectKey(key: string): boolean {
	return /^v1_[A-Za-z0-9_-]{43}$/.test(key)
}

/** True when the parsed origin yields a canonical id (used by tests). */
export function canonicalOriginId(origin: string): string | null {
	const parsed = parseOwnerName(origin)
	return parsed ? sanitizeScopeId(parsed) : null
}
