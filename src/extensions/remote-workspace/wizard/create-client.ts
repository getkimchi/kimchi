import { randomUUID } from "node:crypto"
import type { BearerCredentials } from "../../../auth/gateway-credentials.js"
import { authenticateWorkspaceProbe, createOrUpdateWorkspace } from "../../../sandbox/cloud/auth.js"
import { waitForWorkspaceReady } from "../../../sandbox/cloud/readiness.js"
import { getSecretMappings, listSecretSummaries } from "../../../sandbox/cloud/secrets.js"
import type { SecretSummary, WorkspaceTemplateSummary } from "../../../sandbox/cloud/types.js"
import { listWorkspaceTemplates } from "../../../sandbox/cloud/workspace-templates.js"

export interface CreateClient {
	listTemplates(signal?: AbortSignal): Promise<WorkspaceTemplateSummary[]>
	/** The credentials a create without a selection would inject, as env name → secret id. */
	getSecretMappings(signal?: AbortSignal): Promise<Record<string, string>>
	listSecretSummaries(signal?: AbortSignal): Promise<SecretSummary[]>
	/** Without `secretMappings` the workspace gets every credential; an empty map gives it none. */
	create(input: {
		name: string
		templateName?: string
		secretMappings?: Record<string, string>
	}): Promise<{ id: string }>
	waitUntilReady(id: string, signal: AbortSignal, onStep: (step: "starting") => void): Promise<void>
}

export interface CreateClientDeps {
	/** Called before every request: the wizard can stay open longer than a token lives. */
	credentials: () => BearerCredentials
	endpoint: string | undefined
	orgId: string
	/** Test seams. */
	fetch?: typeof globalThis.fetch
	newId?: () => string
	waitForReady?: typeof waitForWorkspaceReady
}

export function createCreateClient(deps: CreateClientDeps): CreateClient {
	const { endpoint, orgId } = deps
	const waitForReady = deps.waitForReady ?? waitForWorkspaceReady
	return {
		listTemplates(signal) {
			return listWorkspaceTemplates(deps.credentials(), { endpoint, orgId, signal, fetch: deps.fetch })
		},
		getSecretMappings(signal) {
			return getSecretMappings(deps.credentials(), { endpoint, orgId, signal, fetch: deps.fetch })
		},
		listSecretSummaries(signal) {
			return listSecretSummaries(deps.credentials(), { endpoint, orgId, signal, fetch: deps.fetch })
		},
		// The PUT takes no abort signal: once sent, the workspace may exist, and the caller must learn its id.
		async create(input) {
			// There is no POST create: a PUT to an unknown id creates the workspace.
			const id = (deps.newId ?? randomUUID)()
			// "Default" sends neither templateName nor spec, so the server uses its own defaults.
			await createOrUpdateWorkspace(orgId, id, deps.credentials(), input.name, {
				endpoint,
				fetch: deps.fetch,
				...(input.templateName ? { templateName: input.templateName } : {}),
				...(input.secretMappings ? { secretMappings: input.secretMappings } : {}),
			})
			return { id }
		},
		async waitUntilReady(id, signal, onStep) {
			onStep("starting")
			// Read-only: the PUT above already started the workspace, so no resume is needed.
			const creds = await authenticateWorkspaceProbe(id, deps.credentials(), { endpoint, fetch: deps.fetch })
			await waitForReady({ wsUrl: creds.wsUrl, connectToken: creds.connectToken, signal })
		},
	}
}
