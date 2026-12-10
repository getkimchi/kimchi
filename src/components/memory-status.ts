/** Status keys shared by the memory extension and the status-line renderer.
 * Deliberately UI-independent so headless workers can use them without
 * loading the status line's framework/editor graph. */
export const MEMORY_STATUS_KEY = "memory"
export const MEMORY_SAVED_STATUS_KEY = "memory-saved"
