export const REVIEW_ORCHESTRATOR_WRITER_ID = "orchestrator"
export const REVIEW_FINAL_WRITER_ID = "final"
export const REVIEW_FOLLOW_UP_WRITER_ID_PREFIX = "follow-up-"

const INTERNAL_REVIEW_WRITER_IDS = [REVIEW_ORCHESTRATOR_WRITER_ID, REVIEW_FINAL_WRITER_ID]
const REVIEW_FOLLOW_UP_WRITER_ID_PATTERN = new RegExp(`^${REVIEW_FOLLOW_UP_WRITER_ID_PREFIX}[1-9][0-9]*$`)

export function reviewFollowUpWriterId(sequence: number): string {
	return `${REVIEW_FOLLOW_UP_WRITER_ID_PREFIX}${sequence}`
}

/** Internal writers own agent identities and output filenames; custom lenses may not reuse them. */
export function isInternalReviewWriterId(id: string): boolean {
	return INTERNAL_REVIEW_WRITER_IDS.some((writerId) => writerId === id) || REVIEW_FOLLOW_UP_WRITER_ID_PATTERN.test(id)
}
