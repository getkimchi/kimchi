/**
 * Sentinel indicating that a given questionnaire option is
 * meant for custom user input.
 */
export const CUSTOM_OPTION_ID = "__other__"
export const CUSTOM_OPTION_LABEL = "Type your own answer"

/** The card for a questionnaire another session answers: it needs nobody here, so one quiet line says where it went. */
export const heldLine = (session: string) => `Questions go to ${session}`
