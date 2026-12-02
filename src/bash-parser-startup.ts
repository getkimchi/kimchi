import { initBashParser } from "./extensions/permissions/bash-parser.js"

let initPromise: Promise<void> | undefined

export function startBashParserInit(): void {
	if (initPromise) return
	initPromise = initBashParser()
	// The gate reports failures later; this handles a rejection before anyone waits.
	void initPromise.catch(() => {})
}

// Keeps the first promise, so every later wait after a failure gets the same error.
export function waitForBashParser(): Promise<void> {
	startBashParserInit()
	return initPromise ?? Promise.resolve()
}
