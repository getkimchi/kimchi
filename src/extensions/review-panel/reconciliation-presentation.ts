import { capReviewFindingPriority, type ReviewFindingPriority } from "../review-submit/store.js"
import {
	RECONCILIATION_TRIAGE_LIMITS,
	type ReconciliationFinding,
	type ReconciliationPreExisting,
	type SemanticReconciliation,
} from "./types.js"

type AdmissionFinding = Pick<ReconciliationFinding, "priority" | "triage" | "verification">
type PresentationFinding = AdmissionFinding & Required<Pick<ReconciliationFinding, "type">>

export const TRIAGE_REQUIRED_PRIORITIES = new Set<ReviewFindingPriority>(["P0", "P1", "P2", "P3"])
const TRIGGER_CAP_PRIORITIES = new Set<ReviewFindingPriority>(["P0", "P1", "P2"])
export const PRE_EXISTING_SUMMARY_PRIORITIES = new Set<ReviewFindingPriority>(["P2", "P3", "P4"])

function isHighPrioritySecurity(finding: Pick<PresentationFinding, "priority" | "type">): boolean {
	return (finding.priority === "P0" || finding.priority === "P1") && finding.type === "security"
}

export function requiresSafetyBoundaryHarm(finding: PresentationFinding): boolean {
	const triage = finding.triage
	const deliberateSafetyBoundary = triage?.deliberate === true && triage.safety_boundary
	return deliberateSafetyBoundary || isHighPrioritySecurity(finding)
}

function hasReachableSecurityHarm(finding: PresentationFinding): boolean {
	return (
		TRIGGER_CAP_PRIORITIES.has(finding.priority) &&
		(finding.type === "security" || finding.triage?.safety_boundary === true) &&
		(finding.triage?.safety_boundary_harm.trim().length ?? 0) > 0
	)
}

/** Apply the structured P3/P4 admission gate before the existing origin and trigger caps. */
export function admissionPresentation(finding: AdmissionFinding): { priority: ReviewFindingPriority } | "drop" {
	const verification = finding.verification
	if (!verification) return { priority: finding.priority }
	if (verification.admission === "low_impact_discrepancy") {
		if (
			!verification.discrepancy ||
			finding.priority === "P0" ||
			finding.priority === "P1" ||
			finding.priority === "P2"
		) {
			return "drop"
		}
		return { priority: "P4" }
	}
	if (finding.priority === "P4") return { priority: "P3" }
	if (
		verification.admission === "critical_path_test_risk" &&
		(finding.priority === "P0" || finding.priority === "P1" || finding.priority === "P2")
	) {
		return { priority: "P3" }
	}
	return { priority: finding.priority }
}

export function triagePresentation(finding: PresentationFinding) {
	const triage = finding.triage
	// Deferred findings are already excluded from the verdict; retain their real triage for follow-up.
	if (triage?.deferred === true && finding.type !== undefined) {
		return { priority: finding.priority, type: finding.type }
	}
	const cappedForTrigger =
		(triage?.trigger === "rare" || triage?.trigger === "contrived") && TRIGGER_CAP_PRIORITIES.has(finding.priority)
	const reachableSecurityHarm = hasReachableSecurityHarm(finding)
	const deliberateDesign = triage?.deliberate === true && !triage.safety_boundary && !reachableSecurityHarm
	const cappedForUnknownOrigin =
		triage?.origin === "unknown" &&
		(finding.priority === "P0" || finding.priority === "P1") &&
		!isHighPrioritySecurity(finding)
	// Demonstrated reachable security/data-integrity harm never becomes minor solely from trigger triage.
	const triggerSafetyPriority = cappedForTrigger && reachableSecurityHarm ? ("P2" as const) : undefined
	const priority =
		triggerSafetyPriority ??
		(cappedForTrigger || (deliberateDesign && TRIAGE_REQUIRED_PRIORITIES.has(finding.priority))
			? ("P3" as const)
			: cappedForUnknownOrigin
				? ("P2" as const)
				: finding.priority)
	const type = deliberateDesign ? ("design" as const) : finding.type
	return { priority: capReviewFindingPriority(priority, type), type }
}

function compactSummaryNote(value: string): string {
	const singleLine = value.replace(/\s*\r?\n\s*/g, " ").trim()
	const characters = [...singleLine]
	return characters.length <= RECONCILIATION_TRIAGE_LIMITS.summaryTextCharacters
		? singleLine
		: `${characters.slice(0, RECONCILIATION_TRIAGE_LIMITS.summaryTextCharacters - 1).join("")}…`
}

export interface ReconciliationSummaryTriage {
	preExisting: ReconciliationPreExisting[]
	outsideScope: ReconciliationPreExisting[]
	edgeCases: string[]
}

/** Derive public body sections and their separately filtered structured representation. */
export function reconciliationSummaryTriage(semantic: SemanticReconciliation | undefined): ReconciliationSummaryTriage {
	const preExisting = new Map<string, ReconciliationPreExisting>()
	const outsideScope = new Map<string, ReconciliationPreExisting>()
	const add = (item: ReconciliationPreExisting) => {
		const key = JSON.stringify([item.title, item.path, item.line])
		if (!preExisting.has(key)) preExisting.set(key, item)
	}
	for (const item of semantic?.pre_existing ?? []) add(item)
	for (const finding of semantic?.findings ?? []) {
		const admission = admissionPresentation(finding)
		if (admission === "drop") continue
		const scope = finding.triage?.stated_scope
		const preExisting = finding.triage?.origin === "pre_existing"
		if ((scope === "non_goal" || scope === "known_limit") && !preExisting) {
			if (!finding.triage?.deferred) {
				const key = JSON.stringify([finding.title, finding.path, finding.line])
				if (!outsideScope.has(key)) {
					outsideScope.set(key, {
						title: finding.title,
						path: finding.path ?? "",
						...(finding.line === undefined ? {} : { line: finding.line }),
						note: compactSummaryNote(
							`${finding.priority} ${finding.type}, deferred by the PR: ${scope === "known_limit" ? "Known limit" : "Non-goal"}: ${finding.description ?? ""} Evidence: ${finding.triage?.stated_scope_evidence ?? ""}`,
						),
					})
				}
			}
			continue
		}
		if (finding.triage?.origin !== "pre_existing" || finding.type === undefined) continue
		const { priority } = triagePresentation({
			priority: admission.priority,
			type: finding.type,
			triage: finding.triage,
			verification: finding.verification,
		})
		if (!PRE_EXISTING_SUMMARY_PRIORITIES.has(priority)) continue
		add({
			title: finding.title,
			path: finding.path ?? "",
			...(finding.line === undefined ? {} : { line: finding.line }),
			note: compactSummaryNote(`${finding.description ?? ""} Origin evidence: ${finding.triage.origin_evidence}`),
		})
	}
	return {
		// The optional input arrays are bounded; automatic entries retain every moved finding.
		preExisting: [...preExisting.values()],
		outsideScope: [...outsideScope.values()],
		edgeCases: [...new Set(semantic?.edge_cases_considered ?? [])].slice(0, RECONCILIATION_TRIAGE_LIMITS.summaryItems),
	}
}

/** Format the coordinator-owned body block from structured triage only. */
export function reconciliationSummaryTriageLines(
	triage: ReconciliationSummaryTriage,
	publishedPreExisting: number,
): string[] {
	const parts: string[] = []
	if (publishedPreExisting + triage.preExisting.length > 0) {
		const published = `${publishedPreExisting} published finding${publishedPreExisting === 1 ? "" : "s"}`
		const summaryOnly = `${triage.preExisting.length} summary-only issue${triage.preExisting.length === 1 ? "" : "s"}`
		parts.push(`Pre-existing excluded from verdict: ${published}; ${summaryOnly}.`)
	}
	const displayPath = (item: ReconciliationPreExisting) =>
		item.line === undefined ? item.path : `${item.path}:${item.line}`
	if (triage.preExisting.length > 0) {
		parts.push("Pre-existing issues:")
		for (const item of triage.preExisting) parts.push(`- ${item.title} — ${displayPath(item)} — ${item.note}`)
	}
	for (const item of triage.outsideScope) {
		parts.push(`Outside stated scope: ${item.title} — ${displayPath(item)} — ${item.note}`)
	}
	if (triage.edgeCases.length > 0) parts.push(`Edge cases considered: ${triage.edgeCases.join("; ")}`)
	return parts
}

function reconciliationFindingIds(
	findings: SemanticReconciliation["findings"],
	provenance: Readonly<Record<string, readonly string[]>> | undefined,
): string[] {
	const sourceIds = new Set(findings.flatMap((finding) => finding.candidate_ids))
	if (sourceIds.size === 0) return []
	return Object.entries(provenance ?? {})
		.filter(([, candidates]) => candidates.some((id) => sourceIds.has(id)))
		.map(([id]) => id)
		.sort()
}

/** Resolve pre-existing semantic candidates to their final ranked record IDs. */
export function reconciliationPreExistingFindingIds(
	semantic: SemanticReconciliation | undefined,
	provenance: Readonly<Record<string, readonly string[]>> | undefined,
): string[] {
	return reconciliationFindingIds(
		(semantic?.findings ?? []).filter((finding) => finding.triage?.origin === "pre_existing"),
		provenance,
	)
}

/** Resolve deferred semantic candidates to their final ranked record IDs. */
export function reconciliationDeferredFindingIds(
	semantic: SemanticReconciliation | undefined,
	provenance: Readonly<Record<string, readonly string[]>> | undefined,
): string[] {
	return reconciliationFindingIds(
		(semantic?.findings ?? []).filter(
			(finding) => finding.triage?.deferred === true && finding.triage.origin !== "pre_existing",
		),
		provenance,
	)
}
