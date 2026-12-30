import { logTuiNotice } from "../tui-console.js"

let failureReported = false

/** Preview drawing is decorative and must never interrupt the session. */
export function reportUserImagePreviewError(error: unknown): void {
	if (failureReported) return
	failureReported = true
	logTuiNotice(`Image preview drawing failed: ${error instanceof Error ? error.message : String(error)}`)
}
