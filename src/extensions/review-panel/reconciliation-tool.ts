import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { Type } from "typebox"
import { registerReadOnlyToolProvider } from "../../shared/planning/tool-profile-manager.js"
import { REVIEW_RECONCILIATION_SUBMISSION_TOOL_NAME } from "../../shared/review-submissions.js"
import { REVIEW_FINDING_PRIORITIES, REVIEW_FINDING_TYPES, REVIEW_REPLY_VERDICTS } from "../review-submit/store.js"
import { REVIEW_CITATION_GRAMMAR } from "./finding-contract.js"
import {
	RECONCILIATION_TRIAGE_LIMITS,
	REVIEW_FINDING_ADMISSIONS,
	REVIEW_RECONCILIATION_VERSION,
	type SemanticReconciliation,
} from "./types.js"

export const REVIEW_RECONCILIATION_TOOL = REVIEW_RECONCILIATION_SUBMISSION_TOOL_NAME

const priority = Type.Union(REVIEW_FINDING_PRIORITIES.map((value) => Type.Literal(value)))
const findingType = Type.Union(REVIEW_FINDING_TYPES.map((value) => Type.Literal(value)))
const verdict = Type.Union(REVIEW_REPLY_VERDICTS.map((value) => Type.Literal(value)))
const evidenceKind = Type.Union([
	Type.Literal("code_reference"),
	Type.Literal("existing_test"),
	Type.Literal("new_test"),
	Type.Literal("none"),
])
const verification = Type.Object(
	{
		admission: Type.Union(
			REVIEW_FINDING_ADMISSIONS.map((value) => Type.Literal(value)),
			{
				description:
					"P0-P2 require a current defect, supported-path failure, or critical-path test risk. P3 admits those three; low_impact_discrepancy demotes P3 to P4. P4 admits only a concrete low-impact discrepancy; any other basis raises it to P3.",
			},
		),
		contrary_evidence: Type.String({
			maxLength: RECONCILIATION_TRIAGE_LIMITS.contraryEvidenceCharacters,
			description:
				"Required for P0-P3 and for a P4 promoted to P3: one short line naming the real supported production caller or entry point checked and the contrary evidence or falsification outcome. Use the existing triage.origin_evidence base check rather than duplicating it. Unsupported or unresolved claims must not be published as terse P4 findings.",
		}),
		test_search: Type.String({
			maxLength: RECONCILIATION_TRIAGE_LIMITS.testSearchCharacters,
			description:
				"Required for P0-P3, a P4 promoted to P3, and every test-gap finding. Name existing tests and searches outside the changed files. For a finding that makes no missing-test claim and is not test-gap, use exactly 'Not a missing-test claim.' Missing-test claims without an outside-diff search are rejected.",
		}),
		discrepancy: Type.String({
			maxLength: RECONCILIATION_TRIAGE_LIMITS.discrepancyCharacters,
			description:
				"For low_impact_discrepancy, name the concrete current docs, test, or maintenance discrepancy. Empty or whitespace-only text drops a P3/P4 low-impact finding rather than publishing an unsupported P4. Otherwise leave empty.",
		}),
	},
	{ additionalProperties: false },
)

const triage = Type.Object(
	{
		origin: Type.Union([Type.Literal("introduced"), Type.Literal("pre_existing"), Type.Literal("unknown")]),
		origin_evidence: Type.String({
			minLength: 1,
			maxLength: RECONCILIATION_TRIAGE_LIMITS.originEvidenceCharacters,
			description: `Evidence for the root-cause origin. For a pre-existing established pattern, start with the exact labels and separator in 'Earlier instance: <path>[:line]; unchanged root cause: <path>[:line]' and explain the same exposure. Negated, partial, or malformed forms do not qualify. ${REVIEW_CITATION_GRAMMAR} Both locations must normalize to other repository-relative paths, remain unchanged by the locally computed pinned diff, and resolve to non-symlink blobs at the pinned head; provider path coverage and history are not required.`,
		}),
		trigger: Type.Union([
			Type.Literal("common"),
			Type.Literal("occasional"),
			Type.Literal("rare"),
			Type.Literal("contrived"),
			Type.Literal("attacker_controlled"),
		]),
		trigger_note: Type.String({
			minLength: 1,
			maxLength: RECONCILIATION_TRIAGE_LIMITS.triggerNoteCharacters,
			description: `Required non-empty line. For findings admitted at P0-P3 (including P4 promoted to P3), common/occasional, cite at least one repository-relative path or path:line, including an extensionless root file, that shows the shipped caller, configuration, mode, or distribution channel. Paths accept non-control Unicode and #. ${REVIEW_CITATION_GRAMMAR} Affirmative, negated, and modal wording does not affect acceptance. Without a validated citation the coordinator normalizes the trigger to rare; P0-P2 security findings and safety_boundary=true findings with explicit reachable security or data-integrity harm floor at P2, while other trigger-capped findings become P3.`,
		}),
		deliberate: Type.Boolean(),
		deliberate_evidence: Type.String({ maxLength: RECONCILIATION_TRIAGE_LIMITS.deliberateEvidenceCharacters }),
		safety_boundary: Type.Boolean(),
		safety_boundary_harm: Type.String({
			maxLength: RECONCILIATION_TRIAGE_LIMITS.safetyBoundaryHarmCharacters,
			description:
				"One non-empty line required with deliberate=true and safety_boundary=true, and for every P0/P1 finding with type=security whether deliberate or not, naming the concrete boundary and reachable harm. Also record it when relying on the P0-P2 trigger floor or the deliberate P0-P2 security exemption; otherwise empty. For deliberate behavior, the harm must be beyond the change's intended behavior.",
		}),
		stated_scope: Type.Optional(
			Type.Union([
				Type.Literal("within"),
				Type.Literal("non_goal"),
				Type.Literal("known_limit"),
				Type.Literal("done_when"),
			]),
		),
		stated_scope_evidence: Type.Optional(
			Type.String({
				maxLength: RECONCILIATION_TRIAGE_LIMITS.statedScopeEvidenceCharacters,
				description:
					"Direct pr.md or intent.md evidence required for non-goal, known-limit, and done-when classification; inferred brief text is invalid. Any explicit statement, including a general merge-bar rule, may support deferral when its quote has at least three letter-bearing words and occurs only in author body text: after the pr.md Description heading or in intent.md bodies excluding host labels and per-file headings.",
			}),
		),
		deferred: Type.Optional(
			Type.Boolean({
				description:
					"Coordinator-derived marker for a published security, permission-control, or data-loss finding excluded from the verdict. Pre-existing origin takes precedence; other scope conflicts remain summary-only.",
			}),
		),
	},
	{
		additionalProperties: false,
		description:
			"Required for P0-P3 and for a P4 whose verification promotes it to P3. Low-impact P4 findings skip base-origin checks unless classifying scope. Rare/contrived triggers and non-safety deliberate design questions publish at P3, except P0-P2 security findings and safety_boundary=true findings with explicit reachable security or data-integrity harm floor at P2 under a trigger cap. Unknown-origin P0/P1 non-security findings cap at P2; unknown-origin P0/P1 security findings with explicit reachable harm keep their priority. Security, permission-control, and data-loss non-goals/known limits publish as deferred findings excluded from the verdict; other scope conflicts are summary-only. Done-when remains an ordinary finding, and pre-existing origin takes precedence over deferral.",
	},
)

export interface ReconciliationSubmissionBridge {
	value?: SemanticReconciliation
}

/** Result-only schema guidance. The tool never writes an artifact; the panel's
 * strict validator and atomic publication boundary remain authoritative. */
export function createReconciliationSubmissionExtension(
	bridge: ReconciliationSubmissionBridge,
	options: { validate?: (value: SemanticReconciliation) => Promise<void> } = {},
): (pi: ExtensionAPI) => void {
	return function registerReconciliationSubmission(pi: ExtensionAPI): void {
		registerReadOnlyToolProvider(pi, () => [REVIEW_RECONCILIATION_TOOL])
		pi.registerTool({
			name: REVIEW_RECONCILIATION_TOOL,
			label: "Submit Reconciliation Result",
			description:
				"Return the completed semantic reconciliation as structured fields. Omitted finding path, line, description, explanation, suggestion, and type copy from the first candidate. A merged finding may supply synthesized description, explanation, and suggestion fields. A retained single-candidate finding may also correct those body fields with a short correction_reason, required whenever any differs from its source candidate; candidate_ids and anchors stay unchanged, and normal validation applies. Every P0-P3 finding requires triage with root-cause origin evidence, a realistic-trigger classification, and verification with contrary evidence plus an outside-diff test-search declaration; a P4 promoted to P3 has the same requirement. Every fresh finding requires verification.admission. P3 admits only a demonstrated current defect, supported-path failure, or specifically named critical-path test risk; low-impact observations demote to P4 and are dropped without a concrete discrepancy. A demonstrated current defect or supported-path failure submitted as P4 promotes to P3. Missing-test claims without an outside-diff search are rejected. The coordinator applies these admission rules before the existing evidence-based trigger and origin caps. Optionally supply bounded pre_existing summary items and edge_cases_considered notes. Do not state finding counts or per-priority counts in orchestration.summary; the coordinator computes and prepends them. Optionally list environment gap IDs resolved by orchestrator verification. Submit it when final instead of describing the result in prose; if validation returns an error, correct the same submission.",
			parameters: Type.Object(
				{
					schema_version: Type.Literal(REVIEW_RECONCILIATION_VERSION),
					findings: Type.Array(
						Type.Object(
							{
								id: Type.String(),
								path: Type.Optional(Type.String()),
								line: Type.Optional(Type.Integer({ minimum: 1 })),
								title: Type.String(),
								description: Type.Optional(Type.String()),
								explanation: Type.Optional(Type.String()),
								suggestion: Type.Optional(Type.String()),
								priority,
								type: Type.Optional(findingType),
								candidate_ids: Type.Array(Type.String(), { minItems: 1 }),
								correction_reason: Type.Optional(
									Type.String({
										minLength: 1,
										maxLength: 2048,
										description:
											"Short evidence-based rationale; required when a retained single-candidate finding rewrites description, explanation, or suggestion.",
									}),
								),
								triage: Type.Optional(triage),
								verification,
							},
							{ additionalProperties: false },
						),
					),
					decisions: Type.Array(
						Type.Object(
							{
								candidate_id: Type.String(),
								disposition: Type.Union([Type.Literal("retained"), Type.Literal("merged"), Type.Literal("rejected")]),
								finding: Type.Optional(Type.String()),
								reason: Type.String(),
							},
							{ additionalProperties: false },
						),
					),
					pre_existing: Type.Optional(
						Type.Array(
							Type.Object(
								{
									title: Type.String({ minLength: 1, maxLength: RECONCILIATION_TRIAGE_LIMITS.summaryTitleCharacters }),
									path: Type.String({ minLength: 1, maxLength: RECONCILIATION_TRIAGE_LIMITS.summaryPathCharacters }),
									line: Type.Optional(Type.Integer({ minimum: 1, maximum: 2_147_483_647 })),
									note: Type.String({ minLength: 1, maxLength: RECONCILIATION_TRIAGE_LIMITS.summaryTextCharacters }),
								},
								{ additionalProperties: false },
							),
							{ maxItems: RECONCILIATION_TRIAGE_LIMITS.summaryItems },
						),
					),
					edge_cases_considered: Type.Optional(
						Type.Array(Type.String({ minLength: 1, maxLength: RECONCILIATION_TRIAGE_LIMITS.summaryTextCharacters }), {
							maxItems: RECONCILIATION_TRIAGE_LIMITS.summaryItems,
						}),
					),
					threads: Type.Array(
						Type.Object(
							{
								thread_id: Type.String(),
								body: Type.String(),
								action: Type.Union([Type.Literal("resolve"), Type.Literal("reopen"), Type.Literal("none")]),
								verdict: Type.Optional(verdict),
								evidence_kind: Type.Optional(evidenceKind),
								evidence: Type.Optional(Type.String()),
								equivalent_candidate_ids: Type.Optional(Type.Array(Type.String())),
							},
							{ additionalProperties: false },
						),
					),
					orchestration: Type.Optional(
						Type.Object(
							{
								summary: Type.String({ minLength: 1, maxLength: 16_000 }),
								reviewed: Type.Optional(Type.String({ minLength: 1, maxLength: 350, pattern: "^[^\\r\\n]+$" })),
								suite_outcome: Type.Object({
									status: Type.Union([Type.Literal("full"), Type.Literal("partial"), Type.Literal("not_run")]),
									note: Type.String({ minLength: 1, maxLength: 4000 }),
									relevant_failures: Type.Optional(Type.Boolean()),
									failing_commands: Type.Optional(
										Type.Array(
											Type.String({ minLength: 1, maxLength: RECONCILIATION_TRIAGE_LIMITS.failingCommandCharacters }),
											{
												maxItems: RECONCILIATION_TRIAGE_LIMITS.failingCommands,
												description:
													"Committed test paths/commands that failed because of this change; required and non-empty when relevant_failures is true. Reviewer-authored probes never qualify.",
											},
										),
									),
								}),
								unresolved_questions: Type.Array(Type.String({ minLength: 1, maxLength: 2000 }), {
									maxItems: 50,
								}),
								resolved_environment_gaps: Type.Optional(
									Type.Array(Type.String({ minLength: 1, maxLength: 160 }), {
										maxItems: 50,
										description:
											"Stable gap IDs from wait_for_results resolved by the orchestrator's own verification.",
									}),
								),
							},
							{ additionalProperties: false },
						),
					),
				},
				{ additionalProperties: false },
			),
			async execute(_toolCallId, params) {
				await options.validate?.(params)
				bridge.value = params
				return {
					content: [{ type: "text", text: "Structured reconciliation accepted for coordinator publication." }],
					details: { accepted: true, schema_version: REVIEW_RECONCILIATION_VERSION },
				}
			},
		})
	}
}
