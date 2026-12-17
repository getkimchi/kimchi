import { RemoteAuthError, RemoteNetworkError, RemoteQuotaError } from "../../../sandbox/cloud/types.js"
import { NOT_READY_MESSAGE } from "../sessions/connect.js"

export const CREDENTIAL_GONE_MESSAGE =
	"A selected credential is no longer available. Refresh the list on the Credentials step."

const QUOTA_PREFIX = "Unable to provision workspace: "

function errorText(err: unknown): string {
	return err instanceof Error ? err.message : String(err)
}

/** Server reasons come in lower case and without a full stop. */
function asSentence(text: string): string {
	const trimmed = text.trim()
	const capitalised = trimmed.charAt(0).toUpperCase() + trimmed.slice(1)
	return /[.!?]$/.test(capitalised) ? capitalised : `${capitalised}.`
}

/** `waitForWorkspaceReady` reports its 10 minute timeout only through the message. */
export function isReadinessTimeout(err: unknown): boolean {
	return err instanceof RemoteNetworkError && /did not become ready within/.test(err.message)
}

/** The message shown on the Create tab when the create call fails. */
export function createErrorMessage(err: unknown): string {
	if (err instanceof RemoteQuotaError) {
		const detail = err.message.startsWith(QUOTA_PREFIX) ? err.message.slice(QUOTA_PREFIX.length) : err.message
		return `You've reached your workspace limit: ${detail.replace(/\.$/, "")}.`
	}
	if (err instanceof RemoteAuthError && err.statusCode === 403 && /secret mapping/i.test(err.serverMessage ?? "")) {
		return CREDENTIAL_GONE_MESSAGE
	}
	if (err instanceof RemoteAuthError && (err.statusCode === 403 || err.statusCode === 409)) {
		return `${asSentence(err.serverMessage ?? err.message)} Ask an admin, or pick another template.`
	}
	if (isReadinessTimeout(err)) return NOT_READY_MESSAGE
	return `Could not create the workspace: ${errorText(err)}`
}

/**
 * The message shown when the workspace was created but did not come up. The
 * wizard does not open again here: creating again would make a second workspace.
 */
export function startErrorMessage(err: unknown): string {
	if (isReadinessTimeout(err)) return NOT_READY_MESSAGE
	return `The workspace was created, but kimchi could not reach it: ${errorText(err)}. Try again from /remote-workspaces.`
}
