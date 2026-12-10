/**
 * Fail-closed redaction for the Remote upload lane.
 *
 * `redactText` degrades to the original text when a scan fails, which is fine
 * for local-only surfaces but unacceptable before an upload. Remote requires
 * both a valid policy snapshot and a successful scan: either failure throws,
 * and the caller uploads nothing.
 */
import { getRedactionConfigError, redactObjectStringsStrict } from "../../pii-redaction/redactor.js"

export async function strictRedactForRemote(text: string): Promise<string> {
	const settingsError = getRedactionConfigError()
	if (settingsError) {
		throw new Error(`redaction settings invalid: ${settingsError.message}`)
	}
	const redacted = await redactObjectStringsStrict({ text })
	return redacted.text
}
