import { formatBlockedMessage } from "./egress/errors.js"
import { checkHost, type EgressPolicy } from "./egress/policy.js"

export interface ValidationResult {
	valid: true
	url: URL
}

export interface ValidationError {
	valid: false
	error: string
}

export type ValidateURLResult = ValidationResult | ValidationError

export function validateURL(raw: string, policy: EgressPolicy): ValidateURLResult {
	let url: URL
	try {
		url = new URL(raw)
	} catch {
		return { valid: false, error: `Invalid URL: "${raw}" is not a valid URL` }
	}

	if (url.protocol !== "http:" && url.protocol !== "https:") {
		return {
			valid: false,
			error: `Unsupported scheme: "${url.protocol.replace(":", "")}". Only http and https are allowed`,
		}
	}

	const block = checkHost(url.hostname, policy)
	if (block !== undefined) return { valid: false, error: formatBlockedMessage(block) }

	return { valid: true, url }
}
