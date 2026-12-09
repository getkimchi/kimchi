import fs from "node:fs"
import path from "node:path"
import { isProjectWorkspaceCodeAllowed } from "../../project-scope-trust.js"
import type { ServerConfig } from "./types.js"
import { isNormalizedPathWithin, normalizePath } from "./utils.js"

export interface LspExecutionScope {
	/** Original session ctx.cwd, never the LSP client root. */
	readonly sessionCwd: string
}

export const TYPESCRIPT_PROJECT_TRUST_ERROR =
	"TypeScript LSP is disabled because this project is not trusted. Trust the project and retry."

export const TYPESCRIPT_REVOCATION_ERROR = "TypeScript LSP stopped because project trust was revoked."

export class TypeScriptProjectTrustError extends Error {
	constructor(message = TYPESCRIPT_PROJECT_TRUST_ERROR) {
		super(message)
		this.name = "TypeScriptProjectTrustError"
	}
}

/** A trust-policy error, so callers never record it as a server failure. */
export class TypeScriptRevocationError extends TypeScriptProjectTrustError {
	constructor() {
		super(TYPESCRIPT_REVOCATION_ERROR)
		this.name = "TypeScriptRevocationError"
	}
}

export function isWorkspaceTypeScript(config: ServerConfig): boolean {
	return config.name === "typescript-native" || config.name === "typescript-language-server"
}

export function canAcquireServer(config: ServerConfig, scope: LspExecutionScope): boolean {
	return !isWorkspaceTypeScript(config) || isProjectWorkspaceCodeAllowed(scope.sessionCwd)
}

export function assertCanAcquireServer(config: ServerConfig, scope: LspExecutionScope): void {
	if (!canAcquireServer(config, scope)) throw new TypeScriptProjectTrustError()
}

/** Keep TypeScript execution inside the session repository without blocking other languages. */
function isSameRepositoryRoot(root: string, sessionCwd: string): boolean {
	const resolvedRoot = normalizePath(root)
	const resolvedSessionCwd = normalizePath(sessionCwd)
	const rootAboveSession = isNormalizedPathWithin(resolvedSessionCwd, resolvedRoot)
	const rootBelowSession = isNormalizedPathWithin(resolvedRoot, resolvedSessionCwd)
	if (rootAboveSession && rootBelowSession) return true
	if (!rootAboveSession && !rootBelowSession) return false

	// The session's own .git is common to both paths. Any other boundary is a
	// separately mutable repository, including a linked worktree or submodule.
	let dir = rootAboveSession ? resolvedSessionCwd : resolvedRoot
	const stop = rootAboveSession ? resolvedRoot : resolvedSessionCwd
	// Compare with the same case rule as the containment check. An exact
	// compare never matches on a case-insensitive file system when the two
	// paths differ only in case.
	while (!isNormalizedPathWithin(stop, dir)) {
		if (fs.existsSync(path.join(dir, ".git"))) return false
		const parent = path.dirname(dir)
		if (parent === dir) return false
		dir = parent
	}
	return true
}

/** Check both the session grant and the repository that supplies TypeScript code. */
export function canAcquireServerAtRoot(config: ServerConfig, clientRoot: string, scope: LspExecutionScope): boolean {
	return (
		canAcquireServer(config, scope) &&
		(!isWorkspaceTypeScript(config) || isSameRepositoryRoot(clientRoot, scope.sessionCwd))
	)
}

/** Authorize both the session grant and the repository that supplies TypeScript code. */
export function assertCanAcquireServerAtRoot(config: ServerConfig, clientRoot: string, scope: LspExecutionScope): void {
	if (!canAcquireServerAtRoot(config, clientRoot, scope)) throw new TypeScriptProjectTrustError()
}
