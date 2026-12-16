export type ReportOffer =
	| { kind: "tool_failures"; sessionId: string; tool: string; count: number }
	| { kind: "model_failure"; sessionId: string; reason: string; httpStatusCode?: number }
	| { kind: "bad_rating"; sessionId: string; reason?: string }
	| { kind: "crash"; errorType?: string; previousSessionId?: string }

type ReportOfferListener = (offer: ReportOffer) => void

let listener: ReportOfferListener | undefined
let latest: ReportOffer | undefined

/** A startup offer can arrive before the terminal owns a listener. */
export function offerReport(offer: ReportOffer): void {
	try {
		if (!listener) {
			latest = offer
			return
		}
		listener(offer)
	} catch {
		// An offer is auxiliary UI and must never affect the observed failure.
	}
}

export function onReportOffer(next: ReportOfferListener): () => void {
	listener = next
	if (latest !== undefined) {
		const pending = latest
		latest = undefined
		try {
			next(pending)
		} catch {
			// A throwing listener is detached from the failure-producing path.
		}
	}
	return () => {
		if (listener === next) listener = undefined
	}
}
