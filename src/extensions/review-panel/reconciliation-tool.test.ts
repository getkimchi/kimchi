import { Value } from "typebox/value"
import { describe, expect, it } from "vitest"
import { createToolContext } from "../__mocks__/context.js"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import { validateSemanticReconciliation } from "./reconciliation.js"
import { createReconciliationSubmissionExtension, REVIEW_RECONCILIATION_TOOL } from "./reconciliation-tool.js"
import { REVIEW_RECONCILIATION_VERSION, type SemanticReconciliation } from "./types.js"

describe("submit_reconciliation", () => {
	it("describes reasoned single-candidate corrections and coordinator-owned counts", () => {
		const harness = createExtensionApi()
		createReconciliationSubmissionExtension({})(harness.api)
		const tool = harness.getRegisteredTool(REVIEW_RECONCILIATION_TOOL)
		expect(tool.description).toContain(
			"retained single-candidate finding may also correct those body fields with a short correction_reason",
		)
		expect(tool.description).toContain(
			"Do not state finding counts or per-priority counts in orchestration.summary; the coordinator computes and prepends them.",
		)
		expect(tool.parameters).toMatchObject({
			properties: {
				findings: {
					items: {
						properties: {
							correction_reason: { minLength: 1, maxLength: 2048 },
							verification: {
								required: ["admission", "contrary_evidence", "test_search", "discrepancy"],
								properties: {
									contrary_evidence: { maxLength: 2000 },
									test_search: { maxLength: 1000 },
									discrepancy: { maxLength: 500 },
								},
							},
							triage: {
								required: [
									"origin",
									"origin_evidence",
									"trigger",
									"trigger_note",
									"deliberate",
									"deliberate_evidence",
									"safety_boundary",
									"safety_boundary_harm",
								],
								properties: {
									origin_evidence: {
										minLength: 1,
										description: expect.stringContaining("Earlier instance: <path>[:line]"),
									},
									trigger_note: {
										minLength: 1,
										description: expect.stringContaining("Without a validated citation"),
									},
									safety_boundary_harm: {
										maxLength: 2000,
										description: expect.stringContaining(
											"every P0/P1 finding with type=security whether deliberate or not",
										),
									},
									stated_scope_evidence: { maxLength: 2000 },
								},
							},
						},
					},
				},
				pre_existing: { maxItems: 20 },
				edge_cases_considered: { maxItems: 20 },
			},
		})
	})

	it.each([
		{ name: "ASCII title at 80", title: "x".repeat(80), note: "Known limit.", expected: true },
		{ name: "ASCII title above 80", title: "x".repeat(81), note: "Known limit.", expected: false },
		{ name: "accented note at 500 characters", title: "Old issue", note: "é".repeat(500), expected: true },
		{ name: "astral note at 500 characters", title: "Old issue", note: "😀".repeat(500), expected: true },
		{ name: "astral note above 500 characters", title: "Old issue", note: "😀".repeat(501), expected: false },
	])("uses the same schema and coordinator boundary for $name", async ({ title, note, expected }) => {
		const harness = createExtensionApi()
		createReconciliationSubmissionExtension({})(harness.api)
		const tool = harness.getRegisteredTool(REVIEW_RECONCILIATION_TOOL)
		const output: SemanticReconciliation = {
			schema_version: REVIEW_RECONCILIATION_VERSION,
			findings: [],
			decisions: [],
			threads: [],
			pre_existing: [{ title, path: "old.ts", note }],
		}
		let coordinatorAccepted = true
		try {
			await validateSemanticReconciliation(output, [], {
				writer: "final",
				contextDir: "/fixture/context",
				outputDir: "/fixture/output",
			})
		} catch {
			coordinatorAccepted = false
		}
		expect(Value.Check(tool.parameters, output)).toBe(expected)
		expect(coordinatorAccepted).toBe(expected)
	})

	it("accepts withdrawn in the reconciliation reply verdict schema", () => {
		const harness = createExtensionApi()
		createReconciliationSubmissionExtension({})(harness.api)
		const tool = harness.getRegisteredTool(REVIEW_RECONCILIATION_TOOL)
		const output: SemanticReconciliation = {
			schema_version: REVIEW_RECONCILIATION_VERSION,
			findings: [],
			decisions: [],
			threads: [
				{
					thread_id: "spurious",
					body: "The earlier finding is withdrawn because the guard already rejects this input.",
					action: "resolve",
					verdict: "withdrawn",
					evidence_kind: "code_reference",
					evidence: "The guard precedes the cited call at the current head.",
				},
			],
		}

		expect(Value.Check(tool.parameters, output)).toBe(true)
	})

	it("captures schema-shaped structured input without writing an artifact", async () => {
		const bridge: { value?: SemanticReconciliation } = {}
		const harness = createExtensionApi()
		createReconciliationSubmissionExtension(bridge)(harness.api)
		const tool = harness.getRegisteredTool(REVIEW_RECONCILIATION_TOOL)
		expect(tool.name).toBe(REVIEW_RECONCILIATION_TOOL)
		const value = {
			schema_version: REVIEW_RECONCILIATION_VERSION,
			findings: [],
			decisions: [],
			threads: [],
		}
		const controller = new AbortController()
		const result = await tool.execute("call-1", value, controller.signal, undefined, createToolContext())
		expect(result.details).toMatchObject({ accepted: true, schema_version: REVIEW_RECONCILIATION_VERSION })
		expect(bridge.value).toEqual(value)
	})
})
