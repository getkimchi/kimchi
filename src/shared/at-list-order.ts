import type { AutocompleteItem } from "@earendil-works/pi-tui"

// The @ providers are stacked, so `rest` can already hold sessions from an inner provider.
// They are found by object identity, so providers must not clone items.
const sessionItems = new WeakSet<AutocompleteItem>()

export function mergeSessions(
	typed: string,
	sessions: AutocompleteItem[],
	rest: AutocompleteItem[],
): AutocompleteItem[] {
	for (const session of sessions) sessionItems.add(session)
	if (!typed.includes("/")) return [...sessions, ...rest]

	const firstSession = rest.findIndex((item) => sessionItems.has(item))
	if (firstSession === -1) return [...rest, ...sessions]
	return [...rest.slice(0, firstSession), ...sessions, ...rest.slice(firstSession)]
}
