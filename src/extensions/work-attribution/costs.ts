import type { WorkPullRequest } from "@getkimchi/kimchi-bridge/reconcile"

export { decimalNanos, roundedUsd, time, totalRequestCosts, usd } from "@getkimchi/kimchi-bridge/reconcile"

import type { WorkSegment } from "../work-attribution.js"
import type { WorkAccount } from "./scope.js"

/** Billing rows must already be joined to the exact request and scoped to its billing account. */
export interface RequestCostObservation {
	requestId: string
	billingRecordId: string
	/** Exact USD Decimal(18,9); null means the row has no known price yet. */
	costUsd: string | null
	/** Verified billing account; independent of the work selected before dispatch. */
	account?: WorkAccount
}

type Allocation = "pull-request" | "inferred" | "shared" | "unlinked" | "unmerged" | "post-merge" | "unknown"
type PriceStatus = "priced" | "missing" | "invalid" | "conflict"

export interface CostTotal {
	requestIds: string[]
	/** Known subtotal of the included requests. Missing or contradictory billing rows contribute no amount. */
	knownCostUsd: string
	/** Null until all included requests are priced and allocation is unambiguous. */
	totalCostUsd: string | null
}

export interface RequestCostAllocation {
	requestId: string
	/** Account captured with the request's work; null when missing or contradictory. */
	account: WorkAccount | null
	workIds: string[]
	/** Corrections affect allocation only; workIds keeps the request's original identity. */
	linkedWorkIds?: string[]
	linkIds?: string[]
	sessionIds: string[]
	startedAt: string | null
	pullRequestIds: string[]
	allocation: Allocation
	reason?:
		| "request-owner-conflict"
		| "request-time-missing"
		| "pull-request-conflict"
		| "pull-request-invalid"
		| "work-match-unresolved"
		| "work-account-unverified"
		| "work-account-mismatch"
		| "work-link-unresolved"
	segment?: WorkSegment
	billingRecordIds: string[]
	priceStatus: PriceStatus
	knownCostUsd: string
	totalCostUsd: string | null
}

export interface PullRequestCost extends CostTotal {
	/** Confirmed and inferred portions of the headline total. */
	explicit: CostTotal
	inferred: CostTotal
	/** Canonical provider identity; combine with account when comparing totals. */
	key: string
	account: WorkAccount | null
	/** Null when provider metadata is unusable or equally recent observations disagree. */
	pullRequest: WorkPullRequest | null
	workIds: string[]
	sharedRequestIds: string[]
	inferredRequestIds: string[]
	unknownRequestIds: string[]
}

export interface PullRequestCostReport {
	pullRequests: PullRequestCost[]
	requests: RequestCostAllocation[]
	unallocated: Record<Exclude<Allocation, "pull-request">, CostTotal>
}
