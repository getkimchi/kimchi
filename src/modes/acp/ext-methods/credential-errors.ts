import { RequestError } from "@agentclientprotocol/sdk/unstable"
import type { ModelsError } from "@earendil-works/pi-ai/utils/models-error"
import { isInvalidGrantError } from "../../../cli-auth/oauth.js"

/** Application-level JSON-RPC code, mirroring the SSO flow errors
 * (`ssoError` in ./sso.ts): clients MUST branch on `data.code`, never on the
 * numeric code or the message. */
const SSO_CREDENTIAL_JSON_RPC_ERROR_CODE = -32000

/** Machine codes carried in `data.code` of the JSON-RPC error object. */
export type SsoCredentialErrorCode = "SSO_NOT_AUTHENTICATED" | "SSO_REFRESH_FAILED" | "SSO_STORE_UNAVAILABLE"

export function ssoCredentialError(
	code: SsoCredentialErrorCode,
	message: string,
	extra?: Record<string, unknown>,
): RequestError {
	// `message` rides the standard top-level JSON-RPC error field; duplicated
	// into `data` like the SSO flow errors so clients may render either.
	return new RequestError(SSO_CREDENTIAL_JSON_RPC_ERROR_CODE, message, { code, message, ...extra })
}

/** Shared predicate for both methods' invalid-grant branches. */
export function hasInvalidGrantCause(error: ModelsError): boolean {
	return isInvalidGrantError(error.cause)
}

/** Shared by auth_status and sso_credential so both methods classify refresh
 * failures identically. Only the actionable invalid_grant category is exposed;
 * arbitrary issuer/local error text may contain credential material. */
export function refreshFailed(error: ModelsError): RequestError {
	const detail = hasInvalidGrantCause(error) ? "invalid_grant" : "OAuth token refresh failed"
	return ssoCredentialError("SSO_REFRESH_FAILED", `Refreshing the Kimchi SSO credential failed: ${detail}`, {
		detail,
	})
}

/** Store-level failure (unreadable config.json, corrupt auth.json,
 * runtime-construction failure): never expose raw parse, filesystem, keychain,
 * or runtime error text — those can contain credential material. The fixed
 * message also prevents a provider env-var fallback from contradicting the
 * store-unavailable code. A MISSING models.json does not map here —
 * ModelRuntime.create tolerates it absent. */
export function storeUnavailable(context: string): RequestError {
	const message = `${context}: the credential store is unavailable`
	return ssoCredentialError("SSO_STORE_UNAVAILABLE", message)
}
