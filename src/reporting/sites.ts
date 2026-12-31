import { scrubText } from "./scrub.js"

export type ReportClass = "issue" | "handled"

type ValueSpec =
	| { readonly kind: "number" }
	| { readonly kind: "boolean" }
	| { readonly kind: "enum"; readonly of: readonly string[] }
	/** An id from Kimchi's own model catalogue. Never a name the user chose. */
	| { readonly kind: "catalogId" }

export const SITES = {
	model_request: {
		reasons: [
			"budget_exhausted",
			"rate_limit",
			"transport_failure",
			"stream_interrupted",
			"provider_5xx",
			"provider_error",
			"bad_request",
			"content_filter",
			"context_window_exceeded",
			"invalid_request_payload",
			"request_validation_failed",
			"model_retired",
			"platform_key_unavailable",
			"credits_exhausted",
			"unclassified",
		],
		values: {
			httpStatusCode: { kind: "number" },
			retryable: { kind: "boolean" },
			attempts: { kind: "number" },
			subagent: { kind: "boolean" },
			thirdPartyProvider: { kind: "boolean" },
			provider: { kind: "catalogId" },
			model: { kind: "catalogId" },
			routedModel: { kind: "catalogId" },
		},
	},
} as const satisfies Record<string, { reasons: readonly string[]; values: Readonly<Record<string, ValueSpec>> }>

export type SiteId = keyof typeof SITES
export type ReasonOf<S extends SiteId> = (typeof SITES)[S]["reasons"][number]

type ValueType<V> = V extends { readonly kind: "number" }
	? number
	: V extends { readonly kind: "boolean" }
		? boolean
		: V extends { readonly kind: "enum"; readonly of: infer O extends readonly string[] }
			? O[number]
			: V extends { readonly kind: "catalogId" }
				? string
				: never

export type ValuesOf<S extends SiteId> = {
	[K in keyof (typeof SITES)[S]["values"]]?: ValueType<(typeof SITES)[S]["values"][K]>
}

const CATALOG_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,79}$/
const hasOwn = (value: object, key: PropertyKey): boolean => Object.hasOwn(value, key)

export function isSite(x: unknown): x is SiteId {
	return typeof x === "string" && hasOwn(SITES, x)
}

export function isReason<S extends SiteId>(site: S, x: unknown): x is ReasonOf<S> {
	return isSite(site) && typeof x === "string" && (SITES[site].reasons as readonly string[]).includes(x)
}

export function isCatalogId(value: unknown): value is string {
	return (
		typeof value === "string" &&
		CATALOG_ID.test(value) &&
		!value.includes("..") &&
		!value.includes("//") &&
		scrubText(value) === value
	)
}

function fitsSpec(value: unknown, spec: ValueSpec): value is string | number | boolean {
	switch (spec.kind) {
		case "number":
			return typeof value === "number" && Number.isFinite(value)
		case "boolean":
			return typeof value === "boolean"
		case "enum":
			return typeof value === "string" && spec.of.includes(value)
		case "catalogId":
			return isCatalogId(value)
	}
}

export function sanitizeValues(
	site: SiteId,
	raw: unknown,
): { values: Record<string, string | number | boolean>; dropped: number } {
	const values: Record<string, string | number | boolean> = {}
	let dropped = 0
	if (!isSite(site) || (typeof raw !== "object" && typeof raw !== "function") || raw === null) {
		return { values, dropped }
	}
	for (const [key, spec] of Object.entries(SITES[site].values)) {
		try {
			if (!hasOwn(raw, key)) continue
			const value = (raw as Record<string, unknown>)[key]
			if (value === undefined) continue
			if (fitsSpec(value, spec)) values[key] = value
			else dropped++
		} catch {
			dropped++
		}
	}
	try {
		for (const key of Object.keys(raw)) {
			if (hasOwn(SITES[site].values, key)) continue
			if ((raw as Record<string, unknown>)[key] !== undefined) dropped++
		}
	} catch {
		dropped++
	}
	return { values, dropped }
}
