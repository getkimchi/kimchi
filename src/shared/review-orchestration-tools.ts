export const START_LENSES_TOOL = "start_lenses"
export const WAIT_FOR_RESULTS_TOOL = "wait_for_results"
/** Reopened persisted sessions may still contain calls using the former name. */
export const WAIT_FOR_LENSES_TOOL = "wait_for_lenses"
export const START_FOLLOW_UP_TOOL = "start_follow_up"

/** Tools registered for every new orchestrator; the compatibility wait alias is
 * registered only on resume. */
export const REVIEW_ORCHESTRATOR_TOOLS = [START_LENSES_TOOL, WAIT_FOR_RESULTS_TOOL, START_FOLLOW_UP_TOOL] as const
