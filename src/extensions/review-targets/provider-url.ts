import { join } from "node:path"
import type { ProviderReviewRequest } from "./types.js"

// biome-ignore lint/suspicious/noControlCharactersInRegex: Provider-supplied terminal escapes must not reach the display.
const ANSI_CSI = /\u001b\[[0-?]*[ -/]*[@-~]/g
// biome-ignore lint/suspicious/noControlCharactersInRegex: Provider-supplied terminal escapes must not reach the display.
const ANSI_OSC = /\u001b\][^\u0007\u001b]*?(?:\u0007|\u001b\\)/g
// biome-ignore lint/suspicious/noControlCharactersInRegex: Provider-supplied terminal controls must not reach the display.
const TERMINAL_CONTROLS = /[\u0000-\u001f\u007f-\u009f]/g

/** Terminal-safe provider presentation text, independent of Git ref spellings. */
export function sanitizeReviewDisplayText(value: string): string {
	return value.replace(ANSI_CSI, "").replace(ANSI_OSC, "").replace(TERMINAL_CONTROLS, "").replace(/\s+/g, " ").trim()
}

export function friendlyRef(value: string): string {
	return sanitizeReviewDisplayText(value.replace(/^refs\/(?:heads|remotes)\//, ""))
}

export interface ParsedProviderReviewUrl {
	url: string
	provider: ProviderReviewRequest["provider"]
	host: string
	project: string
	number: number
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: Reject decoded controls before provider text reaches errors or terminals.
const UNSAFE_PROVIDER_PATH_CHARACTERS = /[\u0000-\u001f\u007f-\u009f\p{Cf}]/u

function decodedSegments(pathname: string): string[] | undefined {
	try {
		const segments = pathname
			.split("/")
			.filter(Boolean)
			.map((segment) => decodeURIComponent(segment))
		return segments.every(
			(segment) =>
				segment.length > 0 &&
				segment !== "." &&
				segment !== ".." &&
				!segment.includes("/") &&
				!segment.includes("\\") &&
				!UNSAFE_PROVIDER_PATH_CHARACTERS.test(segment),
		)
			? segments
			: undefined
	} catch {
		return undefined
	}
}

/** Remove URL-borne credentials and navigation state before provider use. */
export function sanitizeProviderUrl(url: URL): URL | undefined {
	if (url.protocol !== "https:") return undefined
	url.username = ""
	url.password = ""
	url.search = ""
	url.hash = ""
	return url
}

const GITHUB_PULL_REQUEST_TABS = new Set(["changes", "files", "commits", "checks"])
const GITLAB_MERGE_REQUEST_TABS = new Set(["diffs", "commits", "pipelines"])

function canonicalProviderUrl(url: URL, segmentCount: number): string {
	const segments = url.pathname.split("/").filter(Boolean)
	return `${url.origin}/${segments.slice(0, segmentCount).join("/")}`
}

/** Parse only the public PR/MR URL forms accepted by /review. */
export function parseProviderReviewUrl(input: string): ParsedProviderReviewUrl | undefined {
	let parsed: URL | undefined
	try {
		const requested = new URL(input)
		if (requested.username || requested.password) return undefined
		parsed = sanitizeProviderUrl(requested)
	} catch {
		return undefined
	}
	if (!parsed) return undefined
	const segments = decodedSegments(parsed.pathname)
	if (!segments) return undefined

	if (parsed.hostname.toLowerCase() === "github.com" && !parsed.port) {
		const hasKnownTab = segments.length === 5 && GITHUB_PULL_REQUEST_TABS.has(segments[4])
		if ((segments.length !== 4 && !hasKnownTab) || segments[2] !== "pull" || !/^[1-9]\d*$/.test(segments[3])) {
			return undefined
		}
		const number = Number(segments[3])
		if (!Number.isSafeInteger(number)) return undefined
		return {
			url: canonicalProviderUrl(parsed, 4),
			provider: "github",
			host: "github.com",
			project: `${segments[0]}/${segments[1]}`,
			number,
		}
	}

	const marker = segments.lastIndexOf("-")
	const hasKnownTab = segments.length === marker + 4 && GITLAB_MERGE_REQUEST_TABS.has(segments.at(-1) ?? "")
	const numberText = segments[marker + 2] ?? ""
	if (
		marker < 1 ||
		(segments.length !== marker + 3 && !hasKnownTab) ||
		segments[marker + 1] !== "merge_requests" ||
		!/^[1-9]\d*$/.test(numberText)
	) {
		return undefined
	}
	const number = Number(numberText)
	if (!Number.isSafeInteger(number)) return undefined
	return {
		url: canonicalProviderUrl(parsed, marker + 3),
		provider: "gitlab",
		host: parsed.host.toLowerCase(),
		project: segments.slice(0, marker).join("/"),
		number,
	}
}

function safeCacheSegment(value: string): string {
	if (/^[A-Za-z0-9_.-]+$/.test(value) && value !== "." && value !== "..") return value
	return encodeURIComponent(value)
}

export function reviewRepositoryCachePath(
	request: Pick<ProviderReviewRequest, "host" | "project">,
	cacheRoot: string,
): string {
	const segments = request.project.split("/").map(safeCacheSegment)
	const repository = `${segments.pop()}.git`
	return join(cacheRoot, safeCacheSegment(request.host), ...segments, repository)
}
