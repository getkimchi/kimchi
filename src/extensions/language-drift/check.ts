/**
 * Observe-only detection of an unwanted Chinese reply. It ignores quoted or
 * repeated source material and never changes what the model or user sees.
 *
 * Known limits:
 * - A Chinese passage written from memory without quote marks is flagged.
 * - A Japanese user whose messages so far contain only kanji, no kana, looks
 *   like a Chinese writer, so a Chinese reply there is not flagged.
 * - Drift between two Latin-script languages is out of scope.
 * - The request rule is a heuristic: a missed request gives a false record,
 *   a wrongly accepted one hides a drift.
 */

import { parseSkillBlock } from "@earendil-works/pi-coding-agent"
import { SKILL_INVOKE_PREFIX } from "../skills-manager/skill-triggers.js"

/** Drop what is not prose: fenced code (closed or not), inline code and URLs. */
export function stripNonProse(text: string): string {
	return text
		.replace(/```[\s\S]*?(?:```|$)/g, " ")
		.replace(/~~~[\s\S]*?(?:~~~|$)/g, " ")
		.replace(/`[^`\n]*`/g, " ")
		.replace(/https?:\/\/\S+/g, " ")
}

const HAN = /\p{Script=Han}/gu
export const HAN_RUN = /\p{Script=Han}+/gu
const KANA = /[\p{Script=Hiragana}\p{Script=Katakana}]/gu
const LETTERS = /\p{L}/gu
const LATIN = /\p{Script=Latin}/gu
const HANGUL = /\p{Script=Hangul}/gu
const CYRILLIC = /\p{Script=Cyrillic}/gu

/** Below twenty Han letters, a scattered term is not treated as a Chinese reply. */
export const MIN_HAN_LETTERS = 20
/** A reply with too many non-Han letters is mixed prose, not a Chinese reply. */
const WHOLE_REPLY_HAN_SHARE = 0.3
/** A Chinese final section may follow an otherwise non-Chinese answer. */
const FINAL_SECTION_HAN_SHARE = 0.6
/** At this kana share, Han text is Japanese rather than Chinese. */
const MAX_CHINESE_KANA_SHARE = 0.1
/** Four Han letters distinguish a CJK user message from an incidental term. */
const MIN_USER_HAN_LETTERS = 4
/** Four other-script letters identify a user writing outside Chinese and Latin. */
const MIN_USER_OTHER_LETTERS = 4
/** Four letters are enough to infer which script a user message uses. */
const MIN_USER_SCRIPT_LETTERS = 4
/** Four consecutive Latin words identify a Latin-script user message. */
const MIN_USER_LATIN_RUN = 4
/** Three Latin words amid substantial Han prose make the user's language mixed. */
const MIN_MIXED_LATIN_RUN = 3
/** One kana letter may be incidental; two establish Japanese user text. */
const MIN_USER_KANA_LETTERS = 2
/** A long Han-only message after Japanese text is ambiguous between Japanese and Chinese. */
const MIN_AMBIGUOUS_HAN_LETTERS = 12

export type DriftOutcome = "ok" | "drift" | "unsure"
export const USER_SCRIPTS = ["latin", "han", "kana", "hangul", "cyrillic", "other", "none"] as const
export type UserScript = (typeof USER_SCRIPTS)[number]

export interface DriftCheckInput {
	/** Text of every user message of the branch, oldest first. */
	userTexts: readonly string[]
	/** Text the model read: user messages and tool results, concatenated. */
	readText: string
	/** Text of the assistant message being checked. */
	reply: string
	/** Pinned reply language (config value), if any. */
	pinnedLanguage?: string
	/** Number of user messages that existed when the first drift of this session was recorded. */
	firstDriftUserCount?: number
}

export interface DriftCheckResult {
	outcome: DriftOutcome
	/** Han letters in the reply's own prose. 0 when the reply has fewer than MIN_HAN_LETTERS Han letters. */
	hanLetters: number
	userScript: UserScript
}

function count(text: string, pattern: RegExp): number {
	return text.match(pattern)?.length ?? 0
}

/** Han letters left after stripNonProse. The cheap gate callers use before reading the session. */
export function countHanLetters(reply: string): number {
	return count(stripNonProse(reply), HAN)
}

function dropQuotes(text: string): string {
	return text
		.split("\n")
		.filter((line) => !/^\s*>/.test(line))
		.join("\n")
		.replace(/“[^”\n]*”|「[^」\n]*」|『[^』\n]*』|《[^》\n]*》|"[^"\n]*"/g, " ")
}

function ownReplyText(reply: string, readText: string): string {
	return dropQuotes(stripNonProse(reply)).replace(HAN_RUN, (run) =>
		run.length >= 2 && readText.includes(run) ? " " : run,
	)
}

function isChineseText(text: string, hanShare: number): boolean {
	const han = count(text, HAN)
	const kana = count(text, KANA)
	return (
		han >= MIN_HAN_LETTERS && kana / (han + kana) < MAX_CHINESE_KANA_SHARE && han / count(text, LETTERS) >= hanShare
	)
}

function replyIsChinese(ownText: string): boolean {
	if (isChineseText(ownText, WHOLE_REPLY_HAN_SHARE)) return true
	const sections = ownText.split(/\n\s*\n/).filter((section) => section.trim())
	if (sections.length <= 1) return false
	return isChineseText(sections.at(-1) ?? "", FINAL_SECTION_HAN_SHARE)
}

const LATIN_WORD = /^[("'“‘[]*\p{Script=Latin}+(?:['’-]\p{Script=Latin}+)*[)"'”’\],.!?;:…]*$/u
const RUN_NEUTRAL_WORD = /^[\d#.,:;%()"'“”‘’!?…–—-]+$/u

function longestLatinRun(text: string): number {
	let run = 0
	let longest = 0
	for (const word of text.split(/\s+/).filter(Boolean)) {
		if (LATIN_WORD.test(word)) {
			run += 1
			longest = Math.max(longest, run)
		} else if (!RUN_NEUTRAL_WORD.test(word)) {
			run = 0
		}
	}
	return longest
}

/** The part of a user message that shows which language the user writes in. */
function typedText(raw: string): string {
	const text = raw.replaceAll("\r\n", "\n")
	const skill = parseSkillBlock(text)
	if (skill) return skill.userMessage ?? ""
	if (!text.startsWith(SKILL_INVOKE_PREFIX)) return raw
	// Non-Chinese text after this command shape cannot be distinguished from the skill body.
	const last = text.split(/\n\s*\n/).at(-1) ?? ""
	return /\p{Script=Han}/u.test(last) ? last : ""
}

type UserState = "none" | "chinese" | "mixed" | "other"

function userState(userTexts: readonly string[]): UserState {
	let state: UserState = "none"
	let hasKana = false
	for (const raw of userTexts) {
		const text = stripNonProse(typedText(raw))
		const han = count(text, HAN)
		const kana = count(text, KANA)
		if (kana >= MIN_USER_KANA_LETTERS) hasKana = true
		const other = count(text, LETTERS) - han - count(text, LATIN)
		if (
			han >= MIN_USER_HAN_LETTERS &&
			!hasKana &&
			kana / (han + kana) < MAX_CHINESE_KANA_SHARE &&
			other < MIN_USER_OTHER_LETTERS
		) {
			state = longestLatinRun(text) >= MIN_MIXED_LATIN_RUN ? "mixed" : "chinese"
			continue
		}
		if (han >= MIN_USER_HAN_LETTERS && !hasKana && other >= MIN_USER_OTHER_LETTERS) {
			state = "mixed"
			continue
		}
		if (hasKana && kana === 0 && han >= MIN_AMBIGUOUS_HAN_LETTERS && other < MIN_USER_OTHER_LETTERS) {
			state = "mixed"
			continue
		}
		if (
			longestLatinRun(text) >= MIN_USER_LATIN_RUN ||
			other >= MIN_USER_OTHER_LETTERS ||
			(hasKana && han + kana >= MIN_USER_KANA_LETTERS)
		) {
			state = "other"
		}
	}
	return state
}

const CHINESE_PIN_NAMES = new Set(["zh", "zho", "chi", "cmn", "yue", "chinese", "mandarin", "cantonese"])

export function isChinesePin(pin: string): boolean {
	const value = pin.trim().toLowerCase()
	const firstPart = value.split(/[-_ (]/, 1)[0] ?? ""
	if (CHINESE_PIN_NAMES.has(value) || CHINESE_PIN_NAMES.has(firstPart)) return true
	return (
		/\p{Script=Han}/u.test(value) &&
		!/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(value) &&
		value !== "日本語" &&
		value !== "日本语"
	)
}

const CHINESE_NAME = /\b(?:chinese|mandarin|cantonese)\b|中国語|中文|중국어/i
const REQUEST_FOR_CHINESE =
	/\b(?:answer|reply|respond|write|explain|speak|say|summari[sz]e|describe|translate|continue|switch)\b[^.!?;,:\n]{0,60}?\b(?:in|into|to|using)\s+(?:simplified\s+|traditional\s+)?(?:chinese|mandarin|cantonese)\b(?=\s*(?:$|[.,;:!?)\n]|(?:please|instead|only|now|from|for|and|so|then|too|as|language)\b))|中国語で|중국어로|(?<!不要|别|別|不)用(?:简体|簡體|繁体|繁體)?中文|\buse\s+(?:simplified\s+|traditional\s+)?chinese\b(?=\s*(?:$|[.,;:!?)\n]|(?:please|instead|only|now|from|for|and)\b))/i
const REQUEST_FOR_OTHER_LANGUAGE =
	/\b(?:in|into|to|using)\s+(?:english|french|german|spanish|portuguese|italian|dutch|polish|russian|ukrainian|turkish|japanese|korean)\b/i
const TRANSLATION_REQUEST = /\btranslat\w*\b|翻訳|翻译|번역/i
const NEGATION = /\b(?:not|never|no|stop|without|avoid|why)\b|n['’]t\b|\binstead of\b|\brather than\b/i
const CHINESE_TRANSLATION_TARGET =
	/\b(?:in|into|to)\s+(?:simplified\s+|traditional\s+)?(?:chinese|mandarin|cantonese)\b/i
const CLAUSE_BOUNDARY = /[.!?;,:\n]/

function hasNonNegatedMatch(text: string, pattern: RegExp, namePattern?: RegExp): boolean {
	const globalPattern = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`)
	for (const match of text.matchAll(globalPattern)) {
		const matchIndex = match.index
		const nameIndexWithinMatch = namePattern ? (match[0].match(namePattern)?.index ?? -1) : 0
		if (nameIndexWithinMatch < 0) continue
		const nameIndex = matchIndex + nameIndexWithinMatch
		let clauseStart = 0
		for (let index = nameIndex - 1; index >= 0; index -= 1) {
			if (CLAUSE_BOUNDARY.test(text[index] ?? "")) {
				clauseStart = index + 1
				break
			}
		}
		if (!NEGATION.test(text.slice(clauseStart, nameIndex))) return true
	}
	return false
}

function latestMessageMentionsChinese(userTexts: readonly string[], requestWindow: number): boolean {
	const latestIndex = userTexts.length - 1
	if (latestIndex < 0 || latestIndex >= requestWindow) return false
	return hasNonNegatedMatch(userTexts[latestIndex] ?? "", CHINESE_NAME)
}

function inferUserScript(userTexts: readonly string[]): UserScript {
	const text = userTexts.map(typedText).findLast((raw) => count(stripNonProse(raw), LETTERS) >= MIN_USER_SCRIPT_LETTERS)
	if (text === undefined) return "none"
	const stripped = stripNonProse(text)
	const counts = {
		latin: count(stripped, LATIN),
		han: count(stripped, HAN),
		kana: count(stripped, KANA),
		hangul: count(stripped, HANGUL),
		cyrillic: count(stripped, CYRILLIC),
	}
	const other = count(stripped, LETTERS) - Object.values(counts).reduce((total, value) => total + value, 0)
	const hanPlusKana = counts.han + counts.kana
	if (
		hanPlusKana > 0 &&
		counts.kana / hanPlusKana >= MAX_CHINESE_KANA_SHARE &&
		hanPlusKana >= Math.max(counts.latin, counts.hangul, counts.cyrillic, other)
	) {
		return "kana"
	}
	const candidates: Array<[Exclude<UserScript, "kana" | "none">, number]> = [
		["latin", counts.latin],
		["han", counts.han],
		["hangul", counts.hangul],
		["cyrillic", counts.cyrillic],
		["other", other],
	]
	return candidates.reduce((largest, candidate) => (candidate[1] > largest[1] ? candidate : largest))[0]
}

export function checkReplyLanguage(input: DriftCheckInput): DriftCheckResult {
	const userScript = inferUserScript(input.userTexts)
	if (countHanLetters(input.reply) < MIN_HAN_LETTERS) return { outcome: "ok", hanLetters: 0, userScript }

	const ownText = ownReplyText(input.reply, input.readText)
	const hanLetters = count(ownText, HAN)
	const result = (outcome: DriftOutcome): DriftCheckResult => ({ outcome, hanLetters, userScript })
	if (!replyIsChinese(ownText)) return result("ok")
	if (input.userTexts.length === 0) return result("ok")
	if (input.pinnedLanguage !== undefined && isChinesePin(input.pinnedLanguage)) return result("ok")

	const latest = input.userTexts.at(-1) ?? ""
	const latestIndex = input.userTexts.length - 1
	const requestWindow = input.firstDriftUserCount ?? input.userTexts.length
	const chineseTranslationTarget = hasNonNegatedMatch(latest, CHINESE_TRANSLATION_TARGET)
	if (
		hasNonNegatedMatch(latest, TRANSLATION_REQUEST) &&
		(chineseTranslationTarget || (!REQUEST_FOR_OTHER_LANGUAGE.test(latest) && latestIndex < requestWindow))
	) {
		return result("ok")
	}

	let standingRequest = false
	for (let index = 0; index < Math.min(requestWindow, input.userTexts.length); index += 1) {
		const text = input.userTexts[index] ?? ""
		if (hasNonNegatedMatch(text, REQUEST_FOR_CHINESE, CHINESE_NAME)) standingRequest = true
		else if (REQUEST_FOR_OTHER_LANGUAGE.test(text)) standingRequest = false
	}
	if (standingRequest) return result("ok")

	const mention = latestMessageMentionsChinese(input.userTexts, requestWindow)
	if (input.pinnedLanguage !== undefined) return result(mention ? "unsure" : "drift")

	const state = userState(input.userTexts)
	if (state === "chinese") return result("ok")
	if (mention || state === "mixed") return result("unsure")
	return result("drift")
}
