// Reverse-DNS naming for Kimchi's extensions on the ACP v2 wire.
//
// v2 extensibility (https://agentclientprotocol.com/protocol/v2/draft/extensibility) asks for
// `<reverse-dns-of-a-domain-you-control>/<name>` `_meta` keys and `_<reverse-dns>/<name>` custom
// methods. The shared core speaks the v1 names (`_meta["kimchi.dev"].<field>`,
// `"kimchi/lifetimeUsage"`, `_kimchi.dev/<method>`), which v1 clients depend on, so the rename is a
// boundary concern of the v2 adapter only:
//
//   outbound  _meta: { "kimchi.dev": { a: 1, b: 2 } }  →  { "dev.kimchi/a": 1, "dev.kimchi/b": 2 }
//   outbound  _meta: { "kimchi/lifetimeUsage": u }      →  { "dev.kimchi/lifetimeUsage": u }
//   outbound  method "_kimchi.dev/compact"              →  "_dev.kimchi/compact"
//   inbound   the reverse; the legacy names are accepted as well.
//
// One key per field (not one wrapper object) because upsert updates apply `_meta` as a per-top-level-key
// patch that replaces each key's value whole: separate keys can be set or removed independently.

const V1_NAMESPACE = "kimchi.dev"
const V1_LIFETIME_USAGE = "kimchi/lifetimeUsage"
const V2_PREFIX = "dev.kimchi/"
const LIFETIME_USAGE_FIELD = "lifetimeUsage"

const V1_METHOD_PREFIX = "_kimchi.dev/"
const V2_METHOD_PREFIX = "_dev.kimchi/"

/** Subtrees that carry tool payloads rather than protocol objects; never rewritten (and expensive to walk). */
const OPAQUE_KEYS = new Set(["rawInput", "rawOutput"])

type Rewrite = (meta: Record<string, unknown>) => Record<string, unknown>

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** v1 `_meta` object → v2 key names. */
export function toV2Meta(meta: Record<string, unknown>): Record<string, unknown> {
	const out: Record<string, unknown> = {}
	for (const [key, value] of Object.entries(meta)) {
		if (key === V1_NAMESPACE && isPlainObject(value)) {
			for (const [field, fieldValue] of Object.entries(value)) out[`${V2_PREFIX}${field}`] = fieldValue
		} else if (key === V1_LIFETIME_USAGE) {
			out[`${V2_PREFIX}${LIFETIME_USAGE_FIELD}`] = value
		} else {
			out[key] = value
		}
	}
	return out
}

/** v2 `_meta` object → the names the core reads. Legacy v1 names pass through, so clients may send either. */
export function fromV2Meta(meta: Record<string, unknown>): Record<string, unknown> {
	const out: Record<string, unknown> = {}
	const namespaced: Record<string, unknown> = {}
	for (const [key, value] of Object.entries(meta)) {
		if (!key.startsWith(V2_PREFIX)) {
			out[key] = value
			continue
		}
		const field = key.slice(V2_PREFIX.length)
		if (field === LIFETIME_USAGE_FIELD) out[V1_LIFETIME_USAGE] = value
		else namespaced[field] = value
	}
	if (Object.keys(namespaced).length > 0) {
		out[V1_NAMESPACE] = { ...(isPlainObject(out[V1_NAMESPACE]) ? out[V1_NAMESPACE] : {}), ...namespaced }
	}
	return out
}

/** Apply `rewrite` to every protocol-level `_meta` object inside `value` (a copy is returned; the input is untouched). */
export function mapMeta<T>(value: T, rewrite: Rewrite): T {
	return walk(value, rewrite) as T
}

function walk(value: unknown, rewrite: Rewrite): unknown {
	if (Array.isArray(value)) return value.map((item) => walk(item, rewrite))
	if (!isPlainObject(value)) return value
	const out: Record<string, unknown> = {}
	for (const [key, child] of Object.entries(value)) {
		if (key === "_meta" && isPlainObject(child)) out[key] = rewrite(child)
		else if (OPAQUE_KEYS.has(key)) out[key] = child
		else out[key] = walk(child, rewrite)
	}
	return out
}

export const outboundMeta = <T>(value: T): T => mapMeta(value, toV2Meta)
export const inboundMeta = <T>(value: T): T => mapMeta(value, fromV2Meta)

/** `_kimchi.dev/x` → `_dev.kimchi/x`; any other method is unchanged. */
export function toV2Method(method: string): string {
	return method.startsWith(V1_METHOD_PREFIX) ? `${V2_METHOD_PREFIX}${method.slice(V1_METHOD_PREFIX.length)}` : method
}

/** `_dev.kimchi/x` → `_kimchi.dev/x`; the legacy name and every other method are unchanged. */
export function fromV2Method(method: string): string {
	return method.startsWith(V2_METHOD_PREFIX) ? `${V1_METHOD_PREFIX}${method.slice(V2_METHOD_PREFIX.length)}` : method
}
