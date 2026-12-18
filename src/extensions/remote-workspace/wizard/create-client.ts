import type { BearerCredentials } from "../../../auth/gateway-credentials.js"
import { authenticateWorkspaceProbe, createOrUpdateWorkspace } from "../../../sandbox/cloud/auth.js"
import { waitForWorkspaceReady } from "../../../sandbox/cloud/readiness.js"
import { getSecretMappings, listSecretSummaries } from "../../../sandbox/cloud/secrets.js"
import type { SecretSummary, WorkspaceSpecConfig, WorkspaceTemplateSummary } from "../../../sandbox/cloud/types.js"
import { listWorkspaceTemplates } from "../../../sandbox/cloud/workspace-templates.js"

export interface CreateClient {
	listTemplates(signal?: AbortSignal): Promise<WorkspaceTemplateSummary[]>
	/** The credentials a create without a selection would inject, as env name → secret id. */
	getSecretMappings(signal?: AbortSignal): Promise<Record<string, string>>
	listSecretSummaries(signal?: AbortSignal): Promise<SecretSummary[]>
	/**
	 * Creates the workspace `id`. Pass the same id on a retry: a lost reply may hide a successful create.
	 * Without `secretMappings` the workspace gets every credential; an empty map gives it none.
	 */
	create(input: {
		id: string
		name: string
		templateName?: string
		/** The `kimchi_workspace.yaml` values. Only without a template: the API refuses both. */
		spec?: WorkspaceSpecConfig
		secretMappings?: Record<string, string>
	}): Promise<void>
	waitUntilReady(id: string, signal: AbortSignal, onStep: (step: "starting") => void): Promise<void>
}

export interface CreateClientDeps {
	/** Called before every request: the wizard can stay open longer than a token lives. */
	credentials: () => BearerCredentials
	endpoint: string | undefined
	orgId: string
	/** Test seams. */
	fetch?: typeof globalThis.fetch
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
		// The PUT takes no abort signal: once sent, the workspace may exist, so the caller must learn the result.
		async create(input) {
			// There is no POST create: a PUT to an unknown id creates the workspace.
			// "Default" without kimchi_workspace.yaml sends neither, so the server uses its own defaults.
			await createOrUpdateWorkspace(orgId, input.id, deps.credentials(), input.name, {
				endpoint,
				fetch: deps.fetch,
				...(input.templateName ? { templateName: input.templateName } : {}),
				...(input.spec ? { spec: input.spec } : {}),
				...(input.secretMappings ? { secretMappings: input.secretMappings } : {}),
			})
		},
		async waitUntilReady(id, signal, onStep) {
			onStep("starting")
			// Read-only: the PUT above already started the workspace, so no resume is needed.
			const creds = await authenticateWorkspaceProbe(id, deps.credentials(), { endpoint, fetch: deps.fetch })
			await waitForReady({ wsUrl: creds.wsUrl, connectToken: creds.connectToken, signal })
		},
	}
}
