import {
	getOrgPolicyStatus,
	getOrgReportingIdentity,
	getOrgReportingRevision,
	onOrgPolicyChange,
} from "../org-policy.js"
import { enforceTelemetryEnabled, userAllowsErrorReporting } from "../telemetry-policy.js"

export type GateState = "unknown" | "denied" | "allowed"

export interface ReportingGate {
	state(): GateState
	userReportState(): GateState
	revision(): number
	account(): string
	policyKnown(): boolean
	onChange(listener: () => void): () => void
	dispose(): void
}

/** ACP clients that get no automatic reports. Empty: reporting is on for every client. */
export const REPORTING_DISABLED_ACP_CLIENTS: ReadonlySet<string> = new Set()

export function createReportingGate(options: {
	clientName: () => string | undefined
	env?: NodeJS.ProcessEnv
	disabledClients?: ReadonlySet<string>
}): ReportingGate {
	const env = options.env ?? process.env
	const disabledClients = options.disabledClients ?? REPORTING_DISABLED_ACP_CLIENTS
	const listeners = new Set<() => void>()
	let rememberedRevision = 0
	try {
		rememberedRevision = getOrgReportingRevision()
	} catch {
		// A failed policy read fails closed in state().
	}

	// Create only after OrgPolicyLifecycle.startup(): before then no-credential
	// describes an unperformed lookup rather than a settled policy result.
	const unsubscribePolicy = onOrgPolicyChange(() => {
		try {
			rememberedRevision = getOrgReportingRevision()
		} catch {
			return
		}
		for (const listener of [...listeners]) {
			try {
				listener()
			} catch {
				// A reporting listener cannot break policy publication.
			}
		}
	})

	function policyKnown(): boolean {
		try {
			const kind = getOrgPolicyStatus().kind
			const known = kind === "fresh" || kind === "cached" || kind === "no-credential"
			return known && rememberedRevision === getOrgReportingRevision()
		} catch {
			return false
		}
	}

	return {
		state(): GateState {
			try {
				const clientName = options.clientName()
				if (clientName !== undefined && disabledClients.has(clientName)) return "denied"

				const userEnabled = userAllowsErrorReporting(env)
				if (!policyKnown()) return userEnabled ? "unknown" : "denied"
				// A user-level opt-out must not override enforced company policy.
				return enforceTelemetryEnabled(userEnabled) ? "allowed" : "denied"
			} catch {
				return "denied"
			}
		},
		userReportState(): GateState {
			try {
				if (!policyKnown()) return "unknown"
				// Writing and confirming a report is the user's explicit choice; only the org can deny it.
				return enforceTelemetryEnabled(true) ? "allowed" : "denied"
			} catch {
				return "denied"
			}
		},
		revision(): number {
			try {
				return getOrgReportingRevision()
			} catch {
				return rememberedRevision
			}
		},
		account(): string {
			try {
				return getOrgReportingIdentity() ?? ""
			} catch {
				return ""
			}
		},
		policyKnown,
		onChange(listener: () => void): () => void {
			listeners.add(listener)
			return () => listeners.delete(listener)
		},
		dispose(): void {
			unsubscribePolicy()
			listeners.clear()
		},
	}
}
