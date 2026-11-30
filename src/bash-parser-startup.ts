import { BashParserInitError, initBashParser } from "./extensions/permissions/bash-parser.js"

let initPromise: Promise<void> | undefined

export function startBashParserInit(): void {
	if (initPromise) return
	initPromise = initBashParser()
	// The await path reports failures; this handles rejection before that path runs.
	void initPromise.catch(() => {})
}

export async function awaitBashParserInit(): Promise<void> {
	startBashParserInit()
	try {
		await initPromise
	} catch (error) {
		if (!(error instanceof BashParserInitError)) throw error
		console.error(error.message)
		process.exit(1)
	}
}
