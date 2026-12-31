import { dirname } from "node:path"
import type { ExtensionContext } from "@earendil-works/pi-coding-agent"
import { fetchPriceList, gatewayBase } from "./prices.js"
import { collectSubagentUsage } from "./subagents.js"
import { buildUsageView, type UsageView } from "./view-model.js"

export async function loadUsageView(ctx: ExtensionContext, signal?: AbortSignal): Promise<UsageView> {
	const sessionEntries = ctx.sessionManager.getEntries()
	const branchEntries = ctx.sessionManager.getBranch()
	const contextUsage = ctx.getContextUsage()
	const model = ctx.model?.id
	const modelContextWindow = ctx.model?.contextWindow
	const sessionFile = ctx.sessionManager.getSessionFile()
	let availableModels: ReturnType<typeof ctx.modelRegistry.getAvailable> = []
	try {
		availableModels = ctx.modelRegistry.getAvailable()
	} catch {
		// An unavailable model registry does not prevent the token breakdown.
	}
	const base = gatewayBase([ctx.model, ...availableModels])
	const prices = await fetchPriceList(base, { signal })
	const subagents = await collectSubagentUsage(
		sessionEntries,
		{ baseDir: sessionFile ? dirname(sessionFile) : undefined, signal },
		prices,
	)
	return buildUsageView({
		sessionEntries,
		branchEntries,
		contextUsage,
		model,
		modelContextWindow,
		prices,
		priceListRequested: base !== undefined,
		subagents,
	})
}
