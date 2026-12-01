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
})
const page = z.object({ runs: z.array(run), next_cursor: z.string().optional() })
const action = z.enum(["approve", "decline", "restart"])
const detail = run.extend({
	need: line,
	stop: line.optional(),
	actions: z
		.array(z.string())
		.transform((names) => names.filter((name): name is Action => action.safeParse(name).success)),
	approval: z
		.object({
			ref: z.string().min(1),
			attempt: z.number().int().positive(),
			head: line.optional(),
			pull_request: line.optional(),
		})
		.optional(),
})
const receipt = z.object({ message: line })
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
				receipt.safeParse(raw?.structuredContent).data?.message ??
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
		answer: (choice: Action, selected: Detail) => {
			const args: Record<string, string> = { run_id: selected.id }
			if (choice !== "restart") {
				if (!selected.approval) throw new Error("Read the current approval before answering.")
				args.approval = selected.approval.ref
			}
			return call(`${choice}_run`, args, receipt)
		},
	}
}

export type FactoryClient = ReturnType<typeof factoryClient>
