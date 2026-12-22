export type FeedbackSentiment = "positive" | "negative"

const TYPE_OWN_ANSWER_LABEL = "Type your own answer"

/**
 * Maximum stored reason length. The ACP recording path and the model-switch
 * editor both apply this cap so transcript entries and telemetry agree.
 */
export const MAX_REASON_LENGTH = 300

export function clampReason(reason: string): string {
	return reason.length <= MAX_REASON_LENGTH ? reason : reason.slice(0, MAX_REASON_LENGTH)
}

const POSITIVE_REASONS: string[] = [
	"Solved my task",
	"Followed my instructions",
	"Good code/output quality",
	"Fast response",
	"Auto picked the right model",
	TYPE_OWN_ANSWER_LABEL,
]

const NEGATIVE_REASONS: string[] = [
	"Didn't solve the task",
	"Ignored my instructions",
	"Gave incorrect code/output",
	"Too slow",
	"Auto picked the wrong model",
	TYPE_OWN_ANSWER_LABEL,
]

/**
 * Whether a submitted reason is one of the predefined labels rather than text
 * the user typed. Telemetry reports this so free-form text (which may contain
 * paths, hostnames or pasted code) can be filtered downstream.
 */
export function isPredefinedReason(reason: string): boolean {
	return POSITIVE_REASONS.includes(reason) || NEGATIVE_REASONS.includes(reason)
}
