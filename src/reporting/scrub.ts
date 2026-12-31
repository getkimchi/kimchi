// Order is significant: broader containers are removed before their contents.
const FILE_URL = /file:\/\/[^\s"'<>]+/gi
const URI_ENCODED = /(?:%2[Ff]|%5[Cc])(?:%2[Ff]|%5[Cc]|%[\da-fA-F]{2}|[\w.-])+/g
const UNC_PATH = /(?<![:\w])[\\/]{2}[^\s\\/]+[\\/](?:[^\s\\/]+[\\/]?)*(?::\d+(?::\d+)?)?/g
const WINDOWS_DRIVE = /[A-Za-z]:[\\/](?:[^\s\\/:*?"<>|]+[\\/])+[^\s\\/:*?"<>|]*(?::\d+(?::\d+)?)?/g
const POSIX_ABSOLUTE = /(?<![.\w\\/])\/(?:[\w.+-]+(?: [\w.+-]+)*\/)*[\w.+-]+(?::\d+(?::\d+)?)?\/?/g

/** Redact absolute file paths while leaving relative paths and ordinary URLs alone. */
export function redactPaths(value: string): string {
	return value
		.replace(FILE_URL, "<path>")
		.replace(URI_ENCODED, "<path>")
		.replace(UNC_PATH, "<path>")
		.replace(WINDOWS_DRIVE, "<path>")
		.replace(POSIX_ABSOLUTE, "<path>")
}

/** Keep only the final path component; an empty component must not expose the input. */
export function toBasename(filename: string): string {
	let value = filename.replace(/^file:\/\/\//, "").replace(/^file:\/\//, "")
	value = value.replace(/[\\/]+$/, "")
	return value.split(/[\\/]/).pop() || "<path>"
}

const PEM = /-----BEGIN [^\r\n-]+-----[\s\S]*?(?:-----END [^\r\n-]+-----|$)/g
const URL = /\b(?!file:)[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi
const EMAIL = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi
const AUTHORIZATION = /\b(Bearer|Basic)[ \t]+[A-Za-z0-9+/_=.~-]+/gi
const JWT = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g
const TOKEN =
	/\b(?:sk-|pk-|rk_|sk_|ghp_|gho_|ghu_|ghs_|ghr_|github_pat_|glpat-|xoxa-|xoxb-|xoxp-|xoxr-|xoxs-|npm_|hf_|AKIA|ASIA|AIza)[A-Za-z0-9+/_=.-]{10,}/g
const SENSITIVE_ASSIGNMENT =
	/(?<![\w.-])(["']?)([\w.-]{1,100})(["']?[ \t]{0,5}[=:][ \t]{0,5})("[^"]*"|'[^']*'|[^\s,;}\]]+)/gi
const IPV4 = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g
const IPV6 = /(?<![\w.])(?:[A-Fa-f0-9]{0,4}:){2,}[A-Fa-f0-9]{0,4}(?![\w.])/g
const LONG_TOKEN = /[A-Za-z0-9+/_=-]{24,}/g
const SENSITIVE_KEY = /password|passwd|secret|token|api_key|apikey|api-key|access_key|credential/i

/** Remove common containers for user content, credentials, and machine identifiers. */
export function scrubText(value: string): string {
	// Crash paths must stay bounded even when an upstream message is enormous.
	let result = value.slice(0, 4000).replace(PEM, "<secret>")
	if (result.includes("://")) result = result.replace(URL, "<url>")
	result = result
		.replace(FILE_URL, "<path>")
		.replace(URI_ENCODED, "<path>")
		.replace(UNC_PATH, "<path>")
		.replace(WINDOWS_DRIVE, "<path>")
		.replace(POSIX_ABSOLUTE, "<path>")
	// These otherwise scan a long candidate at every offset when their
	// distinguishing character is absent, which is quadratic on stack text.
	if (result.includes("@")) result = result.replace(EMAIL, "<email>")
	result = result
		.replace(AUTHORIZATION, (_match, scheme: string) => `${scheme} <secret>`)
		.replace(JWT, "<secret>")
		.replace(TOKEN, "<secret>")
	if (SENSITIVE_KEY.test(result))
		result = result.replace(SENSITIVE_ASSIGNMENT, (match, openingQuote: string, key: string, suffix: string) =>
			SENSITIVE_KEY.test(key) ? `${openingQuote}${key}${suffix}<secret>` : match,
		)
	return result
		.replace(IPV4, "<address>")
		.replace(IPV6, (candidate) =>
			candidate.split(":").filter((part) => part.length > 0).length >= 3 ? "<address>" : candidate,
		)
		.replace(LONG_TOKEN, (candidate) => (/[A-Za-z]/.test(candidate) && /\d/.test(candidate) ? "<secret>" : candidate))
}
