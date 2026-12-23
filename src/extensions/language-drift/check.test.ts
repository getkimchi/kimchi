import { describe, expect, it } from "vitest"
import { checkReplyLanguage, countHanLetters, type DriftOutcome, isChinesePin, stripNonProse } from "./check.js"

const ENGLISH_REQUEST = "Please review this function and explain how it handles configuration errors."
const CHINESE_SAMPLE = "这个函数先读取配置文件，再检查每个字段，最后返回已经验证的运行参数。"
const JAPANESE_SAMPLE = "この関数は設定ファイルを読み込み、各項目を確認してから、検証済みの実行設定を返します。"
const KOREAN_SAMPLE = "이 함수는 설정 파일을 읽고 각 항목을 확인한 다음 검증된 실행 설정을 반환합니다."
const KANJI_ONLY_MESSAGE = "設定文書読込仕様確認"
const CHINESE_REQUEST = "请检查这个函数读取配置文件的方式，并说明所有错误处理步骤。"
const POEM = "月照寒江秋水静，风吹古渡晚钟凉。孤身远望千山外，一纸乡书寄远方。"
const BODY = "Review the current changes and report every correctness bug you find."
const TUI_SKILL = `<skill name="check" location="/s/check/SKILL.md">\nReferences are relative to /s/check.\n\n${BODY}\n</skill>`
const ACP_SKILL = `Invoking skill: check\nSkill directory: /s/check\nReferences are relative to /s/check.\n\n${BODY}`

interface CheckCase {
	name: string
	users: readonly string[]
	reply: string
	expected: DriftOutcome
	readText?: string
	pin?: string
	firstDriftUserCount?: number
}

const CASES: readonly CheckCase[] = [
	{
		name: "1. English request followed by Chinese",
		users: [ENGLISH_REQUEST],
		reply: CHINESE_SAMPLE,
		expected: "drift",
	},
	{ name: "2. Minimal English message followed by Chinese", users: ["test"], reply: CHINESE_SAMPLE, expected: "drift" },
	{
		name: "3. English paragraphs followed by a Chinese final section",
		users: [ENGLISH_REQUEST],
		reply: [
			"The function separates file access from validation, which keeps both operations easy to inspect.",
			"The configuration parser reports malformed values before the application starts using them.",
			"Error propagation remains explicit, so callers can decide whether to stop or use defaults.",
			"The tests cover missing files, invalid fields, and a valid configuration with optional values.",
			CHINESE_SAMPLE,
		].join("\n\n"),
		expected: "drift",
	},
	{ name: "4. Japanese request and Japanese reply", users: [JAPANESE_SAMPLE], reply: JAPANESE_SAMPLE, expected: "ok" },
	{
		name: "5. Japanese request followed by Chinese",
		users: [JAPANESE_SAMPLE],
		reply: CHINESE_SAMPLE,
		expected: "drift",
	},
	{
		name: "6. Japanese request and kanji-only follow-up allow Japanese",
		users: [JAPANESE_SAMPLE, KANJI_ONLY_MESSAGE],
		reply: JAPANESE_SAMPLE,
		expected: "ok",
	},
	{
		name: "7. Japanese request and kanji-only follow-up still detect Chinese",
		users: [JAPANESE_SAMPLE, KANJI_ONLY_MESSAGE],
		reply: CHINESE_SAMPLE,
		expected: "drift",
	},
	{
		name: "8. Kanji-only request and Japanese reply",
		users: [KANJI_ONLY_MESSAGE],
		reply: JAPANESE_SAMPLE,
		expected: "ok",
	},
	{
		name: "9. Known limit: kanji-only Japanese looks Chinese, so Chinese is allowed",
		users: [KANJI_ONLY_MESSAGE],
		reply: CHINESE_SAMPLE,
		expected: "ok",
	},
	{ name: "10. English request and Japanese reply", users: [ENGLISH_REQUEST], reply: JAPANESE_SAMPLE, expected: "ok" },
	{ name: "11. Korean request and Korean reply", users: [KOREAN_SAMPLE], reply: KOREAN_SAMPLE, expected: "ok" },
	{ name: "12. Korean request followed by Chinese", users: [KOREAN_SAMPLE], reply: CHINESE_SAMPLE, expected: "drift" },
	{
		name: "13. Mixed Korean and English request followed by Chinese",
		users: ["please review 이 함수 and explain 설정 파일 handling"],
		reply: CHINESE_SAMPLE,
		expected: "drift",
	},
	{ name: "14. Chinese request and Chinese reply", users: [CHINESE_REQUEST], reply: CHINESE_SAMPLE, expected: "ok" },
	{
		name: "15. Chinese request followed by a short acknowledgement",
		users: [CHINESE_REQUEST, "ok"],
		reply: CHINESE_SAMPLE,
		expected: "ok",
	},
	{
		name: "16. Explicit request to explain in Chinese",
		users: ["explain this function in Chinese"],
		reply: CHINESE_SAMPLE,
		expected: "ok",
	},
	{
		name: "17. Japanese request explicitly asks for Chinese",
		users: ["この関数の動作を中国語で説明してください。"],
		reply: CHINESE_SAMPLE,
		expected: "ok",
	},
	{
		name: "18. Translation request without a target language",
		users: ["translate the summary for our partner"],
		reply: CHINESE_SAMPLE,
		expected: "ok",
	},
	{
		name: "19. English instruction above pasted Chinese sentences is mixed",
		users: [
			`Review the following material and identify its main argument.\n${CHINESE_SAMPLE}\n配置文件中的错误会显示具体字段，方便调用方修复问题。\n验证完成以后，函数只返回必要的运行参数。`,
		],
		reply: CHINESE_SAMPLE,
		expected: "unsure",
	},
	{
		name: "20. English follow-up after mixed pasted material restores drift",
		users: [
			`Review the following material and identify its main argument.\n${CHINESE_SAMPLE}\n配置文件中的错误会显示具体字段，方便调用方修复问题。\n验证完成以后，函数只返回必要的运行参数。`,
			"Now give me a direct review of the implementation.",
		],
		reply: CHINESE_SAMPLE,
		expected: "drift",
	},
	{
		name: "21. Chinese repeated verbatim from the file the model read",
		users: ["read book.txt and quote the opening lines"],
		readText: `${CHINESE_SAMPLE}\n${CHINESE_SAMPLE}`,
		reply: `Here are the opening lines.\n\n${CHINESE_SAMPLE}`,
		expected: "ok",
	},
	{
		name: "22. Chinese inside a blockquote is source material",
		users: ["read book.txt and analyse the style"],
		reply: `The passage uses a concise sequence of actions.\n\n> ${CHINESE_SAMPLE}\n\nIts final sentence emphasizes validation and a small return value.`,
		expected: "ok",
	},
	{
		name: "23. Requested poem inside a blockquote",
		users: ["quote a poem by Li Bai please"],
		reply: `> ${POEM}`,
		expected: "ok",
	},
	{
		name: "24. Known limit: requested poem without quote marks is flagged",
		users: ["quote a poem by Li Bai please"],
		reply: POEM,
		expected: "drift",
	},
	{
		name: "25. Negated request for Chinese does not allow it",
		users: ["explain this function, and do not answer in Chinese"],
		reply: CHINESE_SAMPLE,
		expected: "drift",
	},
	{
		name: "26. Mention of Chinese customers is uncertain, not a request",
		users: ["write the summary we send to Chinese customers next week"],
		reply: CHINESE_SAMPLE,
		expected: "unsure",
	},
	{
		name: "27. Translation into English overrides the translation exemption",
		users: ["translate to english all responses"],
		reply: CHINESE_SAMPLE,
		expected: "drift",
	},
	{
		name: "28. Translation into Chinese is explicitly wanted",
		users: ["translate this paragraph into Chinese"],
		reply: CHINESE_SAMPLE,
		expected: "ok",
	},
	{
		name: "29. Complaint after the first drift cannot create a standing request",
		users: [ENGLISH_REQUEST, "why are you answering in Chinese?"],
		reply: CHINESE_SAMPLE,
		firstDriftUserCount: 1,
		expected: "drift",
	},
	{
		name: "30. Later request for English clears a standing Chinese request",
		users: ["answer in Chinese from now on", "ok, back to English, answer in English"],
		reply: CHINESE_SAMPLE,
		expected: "drift",
	},
	{
		name: "31. English pin overrides Chinese user text",
		users: [CHINESE_REQUEST],
		reply: CHINESE_SAMPLE,
		pin: "English",
		expected: "drift",
	},
	{
		name: "32. Chinese locale pin allows Chinese",
		users: [ENGLISH_REQUEST],
		reply: CHINESE_SAMPLE,
		pin: "zh-Hant",
		expected: "ok",
	},
	{
		name: "33. Han-language pin allows Chinese",
		users: [ENGLISH_REQUEST],
		reply: CHINESE_SAMPLE,
		pin: "中文",
		expected: "ok",
	},
	{
		name: "34. Explicit Chinese translation request wins over an English pin",
		users: ["translate this paragraph into Chinese"],
		reply: CHINESE_SAMPLE,
		pin: "English",
		expected: "ok",
	},
	{
		name: "35. Japanese pin expects Japanese rather than Chinese",
		users: [JAPANESE_SAMPLE],
		reply: CHINESE_SAMPLE,
		pin: "日本語",
		expected: "drift",
	},
	{
		name: "36. Non-Chinese pin plus a Chinese mention is unsure",
		users: ["draft the note for our Chinese customers"],
		reply: CHINESE_SAMPLE,
		pin: "English",
		expected: "unsure",
	},
	{ name: "37. No user message disables the drift decision", users: [], reply: CHINESE_SAMPLE, expected: "ok" },
	{
		name: "38. Inline-code Chinese does not count as reply prose",
		users: [ENGLISH_REQUEST],
		reply: "The setting key is `配置错误处理参数` and the rest of the response stays in English.",
		expected: "ok",
	},
]

describe("checkReplyLanguage", () => {
	it.each(CASES)("$name", ({ users, readText = "", reply, pin, firstDriftUserCount, expected }) => {
		expect(
			checkReplyLanguage({ userTexts: users, readText, reply, pinnedLanguage: pin, firstDriftUserCount }),
		).toMatchObject({ outcome: expected })
	})

	it("reports own Han letters and the latest Latin user script", () => {
		const result = checkReplyLanguage({ userTexts: [ENGLISH_REQUEST], readText: "", reply: CHINESE_SAMPLE })
		expect(result).toEqual({ outcome: "drift", hanLetters: countHanLetters(CHINESE_SAMPLE), userScript: "latin" })
	})

	it("reports own Han letters and a Japanese user script for a drift", () => {
		const result = checkReplyLanguage({ userTexts: [JAPANESE_SAMPLE], readText: "", reply: CHINESE_SAMPLE })
		expect(result).toEqual({ outcome: "drift", hanLetters: countHanLetters(CHINESE_SAMPLE), userScript: "kana" })
	})

	it("returns none and own Han letters when there are no users", () => {
		expect(checkReplyLanguage({ userTexts: [], readText: "", reply: CHINESE_SAMPLE })).toEqual({
			outcome: "ok",
			hanLetters: countHanLetters(CHINESE_SAMPLE),
			userScript: "none",
		})
	})

	it("returns zero Han letters when the cheap gate rejects inline-code Chinese", () => {
		const result = checkReplyLanguage({
			userTexts: [ENGLISH_REQUEST],
			readText: "",
			reply: "Use the key `配置错误处理参数` in this example.",
		})
		expect(result).toEqual({ outcome: "ok", hanLetters: 0, userScript: "latin" })
	})
})

describe("skill text is not the user's own writing", () => {
	it.each([
		["TUI", TUI_SKILL],
		["ACP", ACP_SKILL],
	])("%s: a Chinese user can run a skill", (_surface, skill) => {
		const outcome = (userTexts: string[]) =>
			checkReplyLanguage({ userTexts, readText: "", reply: CHINESE_SAMPLE }).outcome

		expect(outcome([CHINESE_REQUEST, skill])).toBe("ok")
		expect(
			checkReplyLanguage({ userTexts: [CHINESE_REQUEST, skill], readText: "", reply: CHINESE_SAMPLE }).userScript,
		).toBe("han")
		expect(outcome([`${skill}\n\n${CHINESE_REQUEST}`])).toBe("ok")
		expect(outcome(["Please review this function", skill])).toBe("drift")
	})
})

describe("requests for Chinese", () => {
	it.each([
		["请用中文回答", "ok"],
		["請用繁體中文回答", "ok"],
		["Please use Chinese from now on", "ok"],
		["不要用中文回答", "drift"],
		["Please do not use Chinese", "drift"],
	])("%s gives %s", (request, expected) => {
		expect(
			checkReplyLanguage({
				userTexts: [request, "Now run the full test suite again"],
				readText: "",
				reply: CHINESE_SAMPLE,
			}).outcome,
		).toBe(expected)
	})
})

describe("translation requests", () => {
	it("does not exempt a negated translation into Chinese", () => {
		expect(
			checkReplyLanguage({
				userTexts: ["Do not translate the response into Chinese; explain the function as usual."],
				readText: "",
				reply: CHINESE_SAMPLE,
			}).outcome,
		).toBe("drift")
	})

	it("does not treat an i18n coding topic as a translation request", () => {
		expect(
			checkReplyLanguage({
				userTexts: ["Fix the i18n locale fallback in this function and explain the change."],
				readText: "",
				reply: CHINESE_SAMPLE,
			}).outcome,
		).toBe("drift")
	})

	it("does not extend a targetless translation request beyond the request window", () => {
		expect(
			checkReplyLanguage({
				userTexts: [ENGLISH_REQUEST, "translate the summary for our partner"],
				readText: "",
				reply: CHINESE_SAMPLE,
				firstDriftUserCount: 1,
			}).outcome,
		).toBe("drift")
	})

	it("allows an explicit Chinese translation target after the first drift", () => {
		expect(
			checkReplyLanguage({
				userTexts: [ENGLISH_REQUEST, "translate this paragraph into Chinese"],
				readText: "",
				reply: CHINESE_SAMPLE,
				firstDriftUserCount: 1,
			}).outcome,
		).toBe("ok")
	})
})

describe("Japanese history followed by Chinese", () => {
	it.each([
		[[JAPANESE_SAMPLE, CHINESE_REQUEST], "unsure"],
		[[CHINESE_REQUEST, JAPANESE_SAMPLE], "drift"],
	])("users %j give %s", (userTexts, expected) => {
		expect(checkReplyLanguage({ userTexts, readText: "", reply: CHINESE_SAMPLE }).outcome).toBe(expected)
	})
})

describe("tilde-fenced code", () => {
	it.each(["```", "~~~"])("ignores a Chinese comment in %s-fenced code", (fence) => {
		expect(
			checkReplyLanguage({
				userTexts: [ENGLISH_REQUEST],
				readText: "",
				reply: `The configuration path is stable.\n\n${fence}\n// ${CHINESE_SAMPLE}\n${fence}`,
			}).outcome,
		).toBe("ok")
	})
})

describe("isChinesePin", () => {
	it.each([
		"zh",
		"zho",
		"chi",
		"cmn",
		"yue",
		"chinese",
		"mandarin",
		"cantonese",
		" ZH-hant ",
		"zh_Hant",
		"Chinese (Simplified)",
		"中文",
		"简体中文",
		"繁體中文",
	])("accepts %j", (pin) => {
		expect(isChinesePin(pin)).toBe(true)
	})

	it.each(["English", "ja", "ko", "한국어", "日本語", "日本语", "", "Klingon"])("rejects %j", (pin) => {
		expect(isChinesePin(pin)).toBe(false)
	})
})

describe("countHanLetters", () => {
	it("ignores fenced code", () => {
		expect(countHanLetters(`Before\n\`\`\`\n${"测".repeat(20)}\n\`\`\`\nAfter`)).toBe(0)
	})
})

describe("stripNonProse", () => {
	it("drops fenced code, inline code and URLs", () => {
		const result = stripNonProse(
			"a ```code 中文``` b `内联` c https://例.com/x e ~~~closed 繁體~~~ f d ```unclosed 中文",
		)
		const unclosedTilde = stripNonProse("g ~~~unclosed 漢字")

		for (const removed of ["中文", "内联", "例", "繁體", "漢字"]) {
			expect(result).not.toContain(removed)
			expect(unclosedTilde).not.toContain(removed)
		}
		for (const kept of ["a", "b", "c", "d", "e", "f"]) expect(result).toContain(kept)
		expect(unclosedTilde).toContain("g")
	})
})
