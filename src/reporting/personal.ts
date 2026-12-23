export interface PersonalIdentity {
	homeDir: string
	userName: string
	hostName: string
	gitUserName?: string
}

const GENERIC_NAMES = new Set([
	"admin",
	"administrator",
	"root",
	"ubuntu",
	"runner",
	"vscode",
	"developer",
	"user",
	"node",
	"localhost",
	"macbook",
])

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

export function safeHomeDirectory(homeDir: string): boolean {
	return homeDir !== "" && homeDir !== "/" && !/^[A-Za-z]:[\\/]?$/.test(homeDir)
}

export function homeDirectoryVariants(homeDir: string): string[] {
	if (!safeHomeDirectory(homeDir)) return []
	return [...new Set([homeDir, homeDir.replaceAll("/", "\\/"), homeDir.replaceAll("/", "%2F")])]
}

function replaceName(text: string, name: string, replacement: string): string {
	if (name.length < 3 || GENERIC_NAMES.has(name.toLowerCase())) return text
	const escaped = escapeRegExp(name)
	if (name.length <= 4) return text.replace(new RegExp(`(?<![\\w])${escaped}(?![\\w])`, "gi"), replacement)
	return text.replace(new RegExp(escaped, "gi"), replacement)
}

export function containsUserName(text: string, userName: string): boolean {
	if (userName.length < 3 || GENERIC_NAMES.has(userName.toLowerCase())) return false
	return new RegExp(`(?<![\\w])${escapeRegExp(userName)}(?![\\w])`, "i").test(text)
}

function replaceWholeWord(text: string, word: string): string {
	return text.replace(new RegExp(`(?<![\\w])${escapeRegExp(word)}(?![\\w])`, "gi"), "<user>")
}

function replaceGitUserName(text: string, gitUserName: string | undefined): string {
	const fullName = gitUserName?.trim() ?? ""
	if (fullName.length === 0 || GENERIC_NAMES.has(fullName.toLowerCase())) return text
	const words = fullName.split(/\s+/).filter((word) => word.length >= 4 && !GENERIC_NAMES.has(word.toLowerCase()))
	let result = text
	for (const word of new Set([fullName, ...words])) result = replaceWholeWord(result, word)
	return result
}

export function containsGitUserName(text: string, gitUserName: string | undefined): boolean {
	const fullName = gitUserName?.trim() ?? ""
	if (fullName.length === 0 || GENERIC_NAMES.has(fullName.toLowerCase())) return false
	return new RegExp(`(?<![\\w])${escapeRegExp(fullName)}(?![\\w])`, "i").test(text)
}

export function replacePersonalData(value: string, identity: PersonalIdentity): string {
	let result = value
	for (const variant of homeDirectoryVariants(identity.homeDir)) {
		result = result.replace(new RegExp(escapeRegExp(variant), "gi"), "~")
	}
	result = result.replace(/(\/Users\/|\/home\/)([^\s/\\"'`<>|:*?,;()[\]{}]+)/gi, "$1<user>")
	result = result.replace(/(\\\/Users\\\/|\\\/home\\\/)([^\s/\\"'`<>|:*?,;()[\]{}]+)/gi, "$1<user>")
	result = result.replace(/(%2fUsers%2f|%2fhome%2f)([^\s/\\"'`<>|:*?,;()[\]{}%]+)/gi, "$1<user>")
	result = result.replace(/([A-Za-z]:[\\/]+Users[\\/]+)([^\s/\\"'`<>|:*?,;()[\]{}]+)/gi, "$1<user>")
	result = replaceName(result, identity.userName, "<user>")
	result = replaceGitUserName(result, identity.gitUserName)
	const hosts = new Set<string>()
	if (identity.hostName.length > 0) {
		hosts.add(identity.hostName)
		hosts.add(identity.hostName.split(".")[0] ?? identity.hostName)
	}
	for (const host of hosts) result = replaceName(result, host, "<host>")
	return result
}
