import { MouseRegion, Spacer } from "@earendil-works/pi-tui"

/** What one child of an assistant message's content container shows. */
export type MessagePartKind = "spacer" | "text" | "thinking" | "status"

// A WeakMap keeps the tag off the upstream component objects and lets them be
// collected with the message.
const partKinds = new WeakMap<object, MessagePartKind>()

/**
 * `collapsed`: thinking is hidden by the user, so this part is the one-line
 * label or its gap. `label`: the `Thought for` line itself, not the gap.
 */
export interface ThinkingPartInfo {
	collapsed: boolean
	label: boolean
	/** Epoch ms; unknown after a resume. The row spans these. */
	startedAt?: number
	endedAt?: number
	/** Time spent thinking. Less than the span when a message has several thinking blocks. */
	durationMs?: number
}

const thinkingInfos = new WeakMap<object, ThinkingPartInfo>()

export function tagMessagePart<T extends object>(child: T, kind: MessagePartKind): T {
	partKinds.set(child, kind)
	return child
}

export function tagThinkingPart<T extends object>(child: T, info: ThinkingPartInfo): T {
	thinkingInfos.set(child, info)
	return tagMessagePart(child, "thinking")
}

export function thinkingPartInfo(child: object): ThinkingPartInfo | undefined {
	return thinkingInfos.get(child)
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
