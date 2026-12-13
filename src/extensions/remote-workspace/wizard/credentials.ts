import { RemoteAuthError } from "../../../sandbox/cloud/types.js"
import type { CreateClient } from "./create-client.js"
import type { WizardUpdate } from "./git-sign-in.js"
import { type CredentialsState, credentialTitle, withCredentials } from "./state.js"

function reasonText(err: unknown): string {
	if (err instanceof RemoteAuthError && err.serverMessage) return err.serverMessage
	return err instanceof Error ? err.message : String(err)
}

/** The user's credentials, sorted by the title the step shows. Never rejects: a failure is a state the step shows. */
export async function loadCredentials(
	client: Pick<CreateClient, "getSecretMappings" | "listSecretSummaries">,
	signal?: AbortSignal,
): Promise<CredentialsState> {
	try {
		const [mappings, summaries] = await Promise.all([
			client.getSecretMappings(signal),
			// Names and hosts are only extra text on the rows.
			client.listSecretSummaries(signal).catch(() => []),
		])
		const byId = new Map(summaries.map((s) => [s.id, s]))
		const rows = Object.entries(mappings)
			.map(([env, secretId]) => {
				const summary = byId.get(secretId)
				return { env, secretId, name: summary?.name, host: summary?.hostPattern }
			})
			.sort((a, b) => credentialTitle(a).localeCompare(credentialTitle(b)) || a.env.localeCompare(b.env))
		return { status: "loaded", rows }
	} catch (err) {
		return { status: "failed", message: reasonText(err) }
	}
}

/** Load the list again into the wizard. When reloads overlap, only the newest one counts. */
export function createCredentialsReloader(load: () => Promise<CredentialsState>): (update: WizardUpdate) => void {
	let newest = 0
	return (update) => {
		const run = ++newest
		// Loaded rows stay on screen while the new list loads.
		update((s) => (s.credentials.status === "loaded" ? s : withCredentials(s, { status: "loading" })))
		void load().then((credentials) => {
			if (run === newest) update((s) => withCredentials(s, credentials))
		})
	}
}
