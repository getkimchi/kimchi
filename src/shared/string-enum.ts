import { type TUnsafe, Type } from "typebox"

/**
 * A `{ type: "string", enum: [...] }` schema typed for TypeBox's `Static`.
 *
 * pi-ai ≥1.5 returns its `StringEnum` as a pi-schema `Schema`, which TypeBox's
 * `Static` cannot infer from (tool params collapse to `unknown`). Pi rebuilds the
 * same helper on TypeBox for extensions (`pi-ai-extension-view.js`) but does not
 * export it from the package, so kimchi's built-in tools use this mirror of it.
 */
export function StringEnum<T extends readonly string[]>(
	values: T,
	options?: { description?: string; default?: T[number] },
): TUnsafe<T[number]> {
	return Type.Unsafe<T[number]>({
		type: "string",
		enum: values,
		...(options?.description && { description: options.description }),
		...(options?.default && { default: options.default }),
	})
}
