import { MouseRegion, Spacer } from "@earendil-works/pi-tui"

/** What one child of an assistant message's content container shows. */
export type MessagePartKind = "spacer" | "text" | "thinking" | "status"

// A WeakMap keeps the tag off the upstream component objects and lets them be
// collected with the message.
const partKinds = new WeakMap<object, MessagePartKind>()

export function tagMessagePart<T extends object>(child: T, kind: MessagePartKind): T {
	partKinds.set(child, kind)
	return child
}

/**
 * Tag when present, else a fallback for children built by upstream's own
 * updateContent. Unknown children count as text: visible is the safe default.
 */
export function messagePartKind(child: object): MessagePartKind {
	const tagged = partKinds.get(child)
	if (tagged) return tagged
	if (child instanceof Spacer) return "spacer"
	if (child instanceof MouseRegion) return "thinking"
	return "text"
}
