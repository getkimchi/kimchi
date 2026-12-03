import { FINDING_DRAFT_TARGETS } from "../review-submit/store.js"

export const REVIEW_FINDING_CONTRACT_PROMPT = `Every review-finding/v1 record must contain the whole finding:
- title: 1..80 Unicode code points after trimming; one plain single line saying what is wrong; no control characters. Example: "Export drops valid empty records".
- description: 1..250 code points after trimming; the impact, who is affected, and how, for quick triage.
- explanation: 1..2000 code points after trimming; the reasoning and evidence. State what you ran (commands, probes, or tests) and the observed results, or state that the finding comes from reading code.
- suggestion: 1..500 code points after trimming; the concrete fix.
- path and line: a valid original-snapshot anchor.
- priority: exactly P0, P1, P2, P3, or P4, rated by likely impact under the conditions that actually trigger it, not by the worst case, against this table:
  P0 — an outage, security hole, or data loss that can happen in production. Example: a request can delete another tenant's data.
  P1 — a main feature is broken, or a likely bug is on the main path. Example: the normal export command fails for valid input.
  P2 — a minor feature is broken, or an edge-case bug with a realistic trigger exists. Example: a valid empty optional filename is mishandled during an ordinary export.
  P3 — affects a few users, or puts a critical path at risk through missing tests or drift-prone maintenance. Example: a security check or data-integrity path lacks regression coverage.
  P4 — negligible impact; minor/edge-path test or maintenance risk, cosmetic duplication, conventions, style, or docs. Example: an edge-path helper has cosmetic duplication, or a guide names a retired option.
  Test gaps and maintainability findings are rated by what is at risk: an untested or drift-prone critical path (security checks, data integrity, or the main user flow) is P3; minor/edge paths or cosmetic duplication are P4. Never rate them above P3 unless a concrete bug is demonstrated; then report it as a bug finding instead. Convention findings always publish as P4; for P3 critical-path maintainability findings, use reliability (or design when questioning intentional behavior).
- realistic trigger: every P0–P2 candidate must say in explanation who hits it, how, and roughly how often under normal use; reconciliation also records this in triage. Frequency values and examples:
  common: most users or most runs of the changed feature hit it; for example, every run of the changed feature or every install via the documented install path.
  occasional: a realistic subset hits it in normal use; for example, users of an optional but supported mode.
  rare: needs an optional feature plus specific timing, concurrency between clients, a provider outage plus a specific state, or an unusual configuration value.
  contrived: crafted input nobody sends in normal use.
  Before rating common or occasional, check that the precondition exists in practice: the distribution channel, mode, configuration or caller is actually shipped and used, not only possible.
  Rare and contrived triggers cap priority at P3. attacker_controlled is not capped; it includes repository content, PR/issue text, tool or network output reaching the model or program, and input crossing a trust boundary the code defends.
- suggestion: weigh fix complexity (new paths, state, guards, or configuration) against trigger likelihood and impact. For rare cases, prefer documenting a known limit or accepting the risk over disproportionate code.
- type: exactly bug, security, reliability, performance, convention, test-gap, docs, or design.
A claim about what a call does (calls a model, writes, sends, blocks, runs N times, or leaks) must be checked at the callee's real definition, not inferred from the call site or from a test that stubs the callee; cite the callee's file:line in explanation.
If the behavior is the change's stated purpose or a limit documented in the change (description, commit message, docs, code comment, or a test asserting it), treat the finding as a design question capped at P3 and use type design. Reconciliation records deliberate: true and deliberate_evidence naming where the intent is stated. Do not cap it when it breaks a safety boundary: a security property, permission control, or data loss/corruption; record safety_boundary: true instead. The change's stated purpose cannot itself count as crossing a boundary: "the feature executes calls the gate used to block" states the purpose, not a crossing. A crossing needs harm beyond the intended behavior, such as data loss the user did not ask for or bypassing a permission prompt. With deliberate: true and safety_boundary: true, reconciliation requires safety_boundary_harm: a one-line statement naming the concrete boundary (which security property, permission control, or data) and the harm that crosses it. Otherwise, argue concrete impact and propose an alternative that preserves the intent. Drop the finding or use P4 when the argument was solely "this looks unintended" and no concrete impact remains.
Draft descriptions toward ${FINDING_DRAFT_TARGETS.description} code points, explanations toward ${FINDING_DRAFT_TARGETS.explanation}, and suggestions toward ${FINDING_DRAFT_TARGETS.suggestion} to leave revision margin; the exact limits still apply.
Never silently shorten a field: rewrite it within the limit and submit again after an actionable rejection.`
