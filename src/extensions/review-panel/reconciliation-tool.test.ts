import { describe, expect, it } from "vitest"
import { createToolContext } from "../__mocks__/context.js"
import { createExtensionApi } from "../__mocks__/extension-api.js"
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
									safety_boundary_harm: {
										maxLength: 2000,
										description: expect.stringContaining(
											"every P0/P1 finding with type=security whether deliberate or not",
										),
									},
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
