import { normalizeHost } from "../../../utils/url.js"

export interface EgressBlock {
	host: string
	address?: string
	reason: string
	optInHelps: boolean
}

// The model sees this text too. Fetched pages can try to steer the model, so the hint tells it to
// leave the decision to the user.
export const OPT_IN_HINT =
	"web_fetch only reaches public internet addresses. The user can allow private networks with `kimchi config set webFetch.allowPrivateNetworks true`. Ask the user. Do not change this setting yourself."

export function formatBlockedMessage(block: EgressBlock, options?: { redirectURL?: string }): string {
	const prefix = options?.redirectURL === undefined ? "Blocked: " : `redirect to "${options.redirectURL}" blocked: `
	let subject: string

	if (block.address === undefined) {
		subject = `"${block.host}" (${block.reason}).`
	} else if (normalizeHost(block.host) === normalizeHost(block.address)) {
		subject = `${block.address} (${block.reason}).`
	} else {
		subject = `"${block.host}" resolves to ${block.address} (${block.reason}).`
	}

	const hint = block.optInHelps ? OPT_IN_HINT : "web_fetch never reaches this address."
	return `${prefix}${subject}\n${hint}`
}

export class EgressBlockedError extends Error {
	readonly block: EgressBlock
	readonly redirectURL?: string

	constructor(block: EgressBlock, options?: { redirectURL?: string }) {
		super(formatBlockedMessage(block, options))
		this.block = block
		this.redirectURL = options?.redirectURL
	}
}

export function abortError(): DOMException {
	return new DOMException("The operation was aborted", "AbortError")
}
