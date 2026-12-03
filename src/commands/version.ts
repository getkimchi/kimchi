import { arch, platform } from "node:os"
import { getVersion } from "../utils.js"

/**
 * The updater runs `version --self-check` on a downloaded binary before it
 * replaces the installed one. A flag on `version` keeps downgrades working:
 * older releases ignore it and only print their version.
 */
export const SELF_CHECK_FLAG = "--self-check"

async function checkBashParser(): Promise<string | undefined> {
	// Loaded here, so plain `kimchi version` and the command registry stay light.
	const { BASH_PARSER_REINSTALL_HINT, initBashParser, parseBash } = await import(
		"../extensions/permissions/bash-parser.js"
	)
	try {
		await initBashParser()
	} catch (error) {
		return error instanceof Error ? error.message : String(error)
	}
	if (parseBash("echo self-check")?.statements.length !== 1) {
		return `Kimchi loaded the bash parser, but it could not parse a simple command. ${BASH_PARSER_REINSTALL_HINT}`
	}
	return undefined
}

export async function runVersion(args: string[]): Promise<number> {
	console.log(`kimchi ${getVersion()}`)
	console.log(`  platform: ${platform()}/${arch()}`)
	console.log(`  node:     ${process.version}`)
	if (!args.includes(SELF_CHECK_FLAG)) return 0

	const failure = await checkBashParser()
	if (failure) {
		console.error(`  self-check failed: ${failure}`)
		return 1
	}
	console.log("  self-check: ok")
	return 0
}
