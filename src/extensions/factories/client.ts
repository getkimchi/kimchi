import type { ExtensionContext } from "@earendil-works/pi-coding-agent"
import { z } from "zod"
import { safePanelText } from "../../components/input-panel.js"
import type { CallMcpGateway } from "../mcp/index.js"

export const setupMessage =
	'Configure and enable a stdio server named "factory" in ~/.config/kimchi/harness/mcp.json, then run /reload.'

const line = z.string().transform((value) => safePanelText(value).replaceAll("\n", " "))
const run = z.object({
	id: z.string().min(1),
	task: line,
	title: line.optional(),
	factory: line.optional(),
	flow: line,
	stage: line,
	status: line,
	status_enum: z.string(),
	stage_progress: z.array(z.object({ stage: line, state: line, state_enum: z.string() })).optional(),
})
const page = z.object({ runs: z.array(run), next_cursor: z.string().optional() })
const action = z.enum(["approve", "decline", "restart"])
const detail = run.extend({
	need: line,
	allowed_actions: z.array(z.object({ action: z.string(), next_stage: line.optional() })).transform((offers) =>
		offers.flatMap((offer) => {
			const known = action.safeParse(offer.action)
			return known.success ? [{ ...offer, action: known.data }] : []
		}),
	),
	pending_approval: z
		.object({
			id: z.string().min(1),
			stage: line,
			merge_request_uri: line.optional(),
			head_sha: line.optional(),
			checks: z
				.object({ complete: z.boolean(), items: z.array(z.object({ name: line, state: line, uri: line.optional() })) })
				.optional(),
		})
		.optional(),
	stop: z
		.object({
			stage: line,
			attempt: z.number().int().positive().optional(),
			result: line.optional(),
			explanation: z.string().transform(safePanelText).optional(),
		})
		.optional(),
	successor_run_id: line.optional(),
})
const failure = z.object({ message: line })
const answerReceipt = z.object({
	run_id: z.string(),
	answer: z.object({
		decision: line,
		answered_by: line.pipe(z.string().min(1)),
		answer_time: line.pipe(z.string().min(1)),
		note: line.optional(),
	}),
})
const restartReceipt = z.object({
	run_id: z.string(),
	successor_run_id: line.pipe(z.string().min(1)),
	already_restarted: z.boolean(),
})
const gatewayDetails = z.object({
	error: z.string().optional(),
	outputGuard: z.unknown().optional(),
	mcpResult: z.object({ isError: z.boolean().optional(), structuredContent: z.unknown() }).optional(),
})

export type Run = z.infer<typeof run>
export type Detail = z.infer<typeof detail>
export type Action = z.infer<typeof action>

export function factoryClient(callGateway: CallMcpGateway, ctx: ExtensionContext) {
	async function call<T>(tool: string, args: Record<string, string>, schema: z.ZodType<T>): Promise<T> {
		const result = await callGateway(ctx, "factory", tool, args)
		if (!result) throw new Error(setupMessage)
		const info = gatewayDetails.safeParse(result.details).data
		if (info?.error === "server_not_found" || info?.error === "server_disabled") throw new Error(setupMessage)
		const raw = info?.mcpResult
		if (info?.outputGuard) throw new Error("The factory reply exceeded the session’s MCP output limit.")
		if (info?.error || raw?.isError) {
			const refusal =
				failure.safeParse(raw?.structuredContent).data?.message ??
				result.content.find((block) => block.type === "text")?.text
			throw new Error(refusal ? safePanelText(refusal) : "The factory server could not complete the request.")
		}
		const parsed = schema.safeParse(raw?.structuredContent)
		if (!parsed.success) throw new Error("The factory server returned an unreadable result.")
		return parsed.data
	}
	return {
		list: (cursor = "") => call("list_runs", cursor ? { cursor } : {}, page),
		get: (id: string) => call("get_run", { run_id: id }, detail),
		answer: async (choice: Action, selected: Detail, note = "") => {
			const args: Record<string, string> = { run_id: selected.id }
			if (note) args.note = note
			if (choice === "restart") {
				const receipt = await call("restart_run", args, restartReceipt)
				if (receipt.run_id !== selected.id || receipt.successor_run_id === selected.id)
					throw new Error("Read the run to verify its successor.")
				return receipt.already_restarted
					? `Already restarted as ${receipt.successor_run_id}.`
					: `Restarted as ${receipt.successor_run_id}.`
			}
			if (!selected.pending_approval) throw new Error("Read the current approval before answering.")
			args.approval_id = selected.pending_approval.id
			const receipt = await call(`${choice}_run`, args, answerReceipt)
			const answer = receipt.answer
			if (receipt.run_id !== selected.id || answer.decision !== choice)
				throw new Error("Read the run to verify its recorded answer.")
			const recorded = `Recorded ${answer.decision} by ${answer.answered_by} at ${answer.answer_time}.`
			return answer.note ? `${recorded} Note: ${answer.note}` : recorded
		},
	}
}

export type FactoryClient = ReturnType<typeof factoryClient>
