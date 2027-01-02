import type { Api, Model } from "@earendil-works/pi-ai"
import type {
	AfterProviderResponseEvent,
	BeforeProviderHeadersEvent,
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent"
import { splitModelRef } from "../../shared/model-ref.js"
import { isAutoRoutedModel } from "./constants.js"

export const BENCHMARK_ROUTER_ASSIGNMENT_ENV = "KIMCHI_BENCHMARK_ROUTER_ASSIGNMENT"
export const BENCHMARK_ROUTER_ASSIGNMENT_CUSTOM_TYPE = "kimchi_benchmark_router_assignment"
export const ROUTER_BYPASS_RANDOMIZATION_HEADER = "X-Kimchi-Router-Bypass-Randomization"
export const ROUTER_ASSIGNMENT_SOURCE_HEADER = "X-Kimchi-Router-Assignment-Source"
export const ROUTER_BYPASS_APPLIED_HEADER = "X-Kimchi-Router-Bypass-Applied"

type Owner = ExtensionContext["sessionManager"]
type RoutedModel = Pick<Model<Api>, "provider" | "id">

const requestedModelByOwner = new WeakMap<Owner, string>()

function record(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}

/**
 * Keep provider-internal retries from hiding unacknowledged attempts. The CLI
 * model overrides the persisted default; workflow subprocesses use the latter.
 */
export function forceBenchmarkProviderRetriesOff(
	settings: Record<string, unknown>,
	cliModelRef?: string,
	cliProvider?: string,
): boolean {
	if (process.env[BENCHMARK_ROUTER_ASSIGNMENT_ENV] !== "1") return false
	const cliModel = cliModelRef ? splitModelRef(cliModelRef) : undefined
	const provider = cliModel?.provider ?? (cliModelRef ? cliProvider : undefined) ?? settings.defaultProvider
	const id = cliModel?.modelId ?? cliModelRef ?? settings.defaultModel
	if (typeof provider !== "string" || typeof id !== "string" || !isAutoRoutedModel({ provider, id })) return false
	const retry = record(settings.retry) ?? {}
	const providerRetry = record(retry.provider) ?? {}
	if (providerRetry.maxRetries === 0) return false
	settings.retry = { ...retry, provider: { ...providerRetry, maxRetries: 0 } }
	return true
}

function responseHeader(event: AfterProviderResponseEvent | undefined, name: string): string | undefined {
	if (!event) return undefined
	const headers = event.headers as unknown as Headers | Record<string, string>
	const value =
		headers instanceof Headers
			? headers.get(name)
			: Object.entries(headers).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1]
	return value?.trim()
}

/** Opt one Auto provider request into benchmark routing and remember its response owner. */
export function beginBenchmarkRouterAssignment(
	pi: ExtensionAPI,
	event: BeforeProviderHeadersEvent,
	owner: Owner,
	model: RoutedModel | undefined,
): void {
	// Some HTTP errors bypass after_provider_response. Preserve the earlier
	// attempt as unacknowledged before starting its retry instead of losing it.
	captureBenchmarkRouterAssignment(pi, undefined, owner)
	if (process.env[BENCHMARK_ROUTER_ASSIGNMENT_ENV] !== "1" || !isAutoRoutedModel(model)) return
	event.headers[ROUTER_BYPASS_RANDOMIZATION_HEADER] = "1"
	requestedModelByOwner.set(owner, model.id)
}

/** Persist every acknowledgement, including failed attempts and missing headers. */
export function captureBenchmarkRouterAssignment(
	pi: ExtensionAPI,
	event: AfterProviderResponseEvent | undefined,
	owner: Owner,
): void {
	const requestedModel = requestedModelByOwner.get(owner)
	requestedModelByOwner.delete(owner)
	if (!requestedModel) return
	const rawSource = responseHeader(event, ROUTER_ASSIGNMENT_SOURCE_HEADER)?.toLowerCase()
	const source = rawSource === "router" || rawSource === "random" ? rawSource : "unknown"
	pi.appendEntry(BENCHMARK_ROUTER_ASSIGNMENT_CUSTOM_TYPE, {
		version: 1,
		requestedModel,
		source,
		bypassApplied: responseHeader(event, ROUTER_BYPASS_APPLIED_HEADER) === "1",
		...(event ? { status: event.status } : {}),
	})
}
