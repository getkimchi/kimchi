import { parseArgs as parsePiArgs } from "@earendil-works/pi-coding-agent"
import { stripAdditionalSkillsPathsArg } from "../../../cli-args.js"

/** Expects args after normalizeResumeIdArgs, so `--resume <id>` is already `--session <id>`. */
export function opensResumePicker(args: string[]): boolean {
	return parsePiArgs(stripAdditionalSkillsPathsArg(args)).resume === true
}

export function shouldSkipStartupLoad(opts: { wizardRan: boolean; args: string[] }): boolean {
	return opts.wizardRan || opensResumePicker(opts.args)
}
