/**
 * Running sessions and saved chats of one workspace, for the browser. Listing must never wake
 * a workspace, so it uses the read-only probe authentication.
 */

import type { BearerCredentials } from "../../../auth/gateway-credentials.js"
import { authenticateWorkspaceProbe } from "../../../sandbox/cloud/auth.js"
import type { Workspace } from "../../../sandbox/cloud/types.js"
import { listSavedChats, type SavedChat } from "./chats.js"
import type { KeeperKind } from "./keeper.js"
import type { RemoteSsh, RemoteTarget } from "./remote-ssh.js"
import { isUsableTmux, listCommand, parseListOutput, type RunningSession } from "./tmux.js"

const LIST_TIMEOUT_MS = 8_000

export interface ListRunningInput {
	workspace: Pick<Workspace, "id" | "name">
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

async function probeTarget(input: ListRunningInput, deps: Partial<CatalogDeps>): Promise<RemoteTarget> {
	const probe = deps.authenticateWorkspaceProbe ?? authenticateWorkspaceProbe
	const creds = await probe(input.workspace.id, input.credentials, { endpoint: input.endpoint, signal: input.signal })
	return {
		workspaceName: input.workspace.name,
		host: creds.host,
		credentials: input.credentials,
	}
}

async function readRunning(input: ListRunningInput, target: RemoteTarget): Promise<ListRunningResult> {
	const result = await input.ssh.exec(target, listCommand(), { timeoutMs: LIST_TIMEOUT_MS, signal: input.signal })
	// The list command ends in `true`, so any other exit code is ssh's own failure.
	if (result.code !== 0) {
		const detail = result.stderr.trim().split("\n")[0] || `ssh exited with code ${result.code}`
		throw new Error(`Could not list sessions in ${input.workspace.name}: ${detail}`)
	}
	const parsed = parseListOutput(result.stdout)
	if (!isUsableTmux(parsed.tmux)) return { keeper: "plain", sessions: [] }
	return { keeper: "tmux", sessions: parsed.sessions }
}

/** Throws when the workspace cannot be reached; the caller shows the count as unknown. */
export async function listRunning(
	input: ListRunningInput,
	deps: Partial<CatalogDeps> = {},
): Promise<ListRunningResult> {
	const timeoutSignal = AbortSignal.timeout(LIST_TIMEOUT_MS)
	const signal = input.signal ? AbortSignal.any([input.signal, timeoutSignal]) : timeoutSignal
	const probeInput = { ...input, signal }
	return readRunning(probeInput, await probeTarget(probeInput, deps))
}

export interface ChatListing {
	saved: SavedChat[]
	/** `listChats` always fills it. Without it, the panel's own sessions are used. */
	running?: ListRunningResult
}

/** Throws when either list fails: with only one, a running chat would also show as saved. */
export async function listChats(input: ListRunningInput, deps: Partial<CatalogDeps> = {}): Promise<ChatListing> {
	const target = await probeTarget(input, deps)
	const [saved, running] = await Promise.all([
		listSavedChats(input.ssh, target, input.signal),
		readRunning(input, target),
	])
	return { saved, running }
}
