/**
 * Running sessions of one workspace, for the browser. Listing must never wake
 * a workspace, so it uses the read-only probe authentication.
 */

import type { BearerCredentials } from "../../../auth/gateway-credentials.js"
import { authenticateWorkspaceProbe } from "../../../sandbox/cloud/auth.js"
import type { Workspace } from "../../../sandbox/cloud/types.js"
import type { KeeperKind } from "./keeper.js"
import type { RemoteSsh, RemoteTarget } from "./remote-ssh.js"
import { isUsableTmux, listCommand, parseListOutput, type RunningSession } from "./tmux.js"

const LIST_TIMEOUT_MS = 8_000

export interface ListRunningInput {
	workspace: Workspace
	credentials: BearerCredentials
	endpoint?: string
	ssh: RemoteSsh
	signal?: AbortSignal
}

export interface ListRunningResult {
	keeper: KeeperKind
	sessions: RunningSession[]
}

export interface CatalogDeps {
	authenticateWorkspaceProbe: typeof authenticateWorkspaceProbe
}

/** Throws when the workspace cannot be reached; the caller shows the count as unknown. */
export async function listRunning(
	input: ListRunningInput,
	deps: Partial<CatalogDeps> = {},
): Promise<ListRunningResult> {
	const probe = deps.authenticateWorkspaceProbe ?? authenticateWorkspaceProbe
	const creds = await probe(input.workspace.id, input.credentials, { endpoint: input.endpoint })
	const target: RemoteTarget = {
		workspaceId: input.workspace.id,
		workspaceName: input.workspace.name,
		host: creds.host,
		credentials: input.credentials,
	}
	const result = await input.ssh.exec(target, listCommand(), { timeoutMs: LIST_TIMEOUT_MS, signal: input.signal })
	// The list command ends in `|| true`, so any other exit code is ssh's own failure.
	if (result.code !== 0) {
		const detail = result.stderr.trim().split("\n")[0] || `ssh exited with code ${result.code}`
		throw new Error(`Could not list sessions in ${input.workspace.name}: ${detail}`)
	}
	const parsed = parseListOutput(result.stdout)
	if (!isUsableTmux(parsed.tmux)) return { keeper: "plain", sessions: [] }
	return { keeper: "tmux", sessions: parsed.sessions }
}
