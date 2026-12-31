declare const __KIMCHI_FIXED_ERROR_MESSAGES__: readonly string[] | undefined

const builtInMessages =
	typeof __KIMCHI_FIXED_ERROR_MESSAGES__ !== "undefined" &&
	Array.isArray(__KIMCHI_FIXED_ERROR_MESSAGES__) &&
	__KIMCHI_FIXED_ERROR_MESSAGES__.every((message) => typeof message === "string")
		? __KIMCHI_FIXED_ERROR_MESSAGES__
		: []
let fixedMessages = new Set(builtInMessages)

/** True when the text is exactly one of the error messages written out in full in our own source code. */
export function isFixedErrorMessage(value: unknown): value is string {
	return typeof value === "string" && fixedMessages.has(value)
}

/** Tests only: replace the list, or restore the built-in one with `undefined`. */
export function setFixedErrorMessagesForTests(messages: readonly string[] | undefined): void {
	fixedMessages = new Set(messages ?? builtInMessages)
}
