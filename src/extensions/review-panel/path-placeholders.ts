import { homedir } from "node:os"
import type { ReviewPresentationPaths } from "./types.js"

/** Replace only exact coordinator/home prefixes, longest first, to avoid redacting a parent before its children. */
export function replaceReviewPaths(
	value: string,
	paths: ReviewPresentationPaths | undefined,
	homeDirectory = homedir(),
): string {
	const aliases: Array<[string, string]> = [
		...(paths?.checkoutPaths ?? []).map((path): [string, string] => [path, "<checkout>"]),
		...(paths?.scratchPaths ?? []).map((path): [string, string] => [path, "<scratch>"]),
		...(paths?.reviewRoot ? [[paths.reviewRoot, "<review>"] as [string, string]] : []),
		[homeDirectory, "~"],
	]
	aliases.sort((left, right) => right[0].length - left[0].length)
	let text = value
	for (const [path, placeholder] of aliases) {
		if (path) text = text.split(path).join(placeholder)
	}
	return text
}
