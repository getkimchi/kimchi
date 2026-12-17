import { generateKeyPairSync } from "node:crypto"
import { describe, expect, it } from "vitest"
import { scrubPrivateKeys, scrubSecretAssignments } from "./secret-assignments.js"

const MARKER = "[REDACTED-SECRET_FIELD]"
const PRIVATE_KEY_MARKER = "[REDACTED-PRIVATE_KEY]"

function privateKeyBodyLines(key: string): string[] {
	return key
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.length > 0 && !line.startsWith("-----"))
}

describe("scrubSecretAssignments", () => {
	it("redacts short secrets in environment, object, and header syntax", () => {
		expect(scrubSecretAssignments("DB_PASSWORD=hunter2")).toBe(`DB_PASSWORD=${MARKER}`)
		expect(scrubSecretAssignments('password: "hunter2"')).toBe(`password: "${MARKER}"`)
		expect(scrubSecretAssignments('{"password":"hunter2","api_key":"k-99"}')).toBe(
			`{"password":"${MARKER}","api_key":"${MARKER}"}`,
		)
		expect(scrubSecretAssignments("x-api-key: 9f8e7d6c5b4a")).toBe(`x-api-key: ${MARKER}`)
		expect(scrubSecretAssignments("credential = 'short'")).toBe(`credential = '${MARKER}'`)
	})

	it("redacts quoted values with escaped and repeatedly escaped quotes", () => {
		expect(scrubSecretAssignments(String.raw`{\"password\":\"hunter2\"}`)).toBe(
			String.raw`{\"password\":\"${MARKER}\"}`,
		)
		expect(scrubSecretAssignments(String.raw`\\\"password\\\":\\\"hunter2\\\"`)).toBe(
			String.raw`\\\"password\\\":\\\"${MARKER}\\\"`,
		)
	})

	it("leaves exclusions and type annotations unchanged", () => {
		const unchanged = [
			"password=[REDACTED-GENERIC_SECRET]",
			"password=$PASSWORD",
			"password=<password>",
			"password=(password)",
			"password={value}",
			"password=true",
			"password=false",
			"password=null",
			"password=undefined",
			"password=none",
			"MAX_TOKENS=4096",
			"token=Int64",
			"token=uint64_t",
			"token=Float32Array",
			"token=BigUint64Array",
			"token=getToken()",
			"password=",
			'password=""',
			"password: hunter",
			"function f(token: string, password: string) { return token }",
		].join("\n")
		expect(scrubSecretAssignments(unchanged)).toBe(unchanged)
	})

	it("redacts a whole marker-prefixed value unless it contains only markers", () => {
		expect(scrubSecretAssignments('{"private_key":"[REDACTED-PRIVATE_KEY]\\nMIIsecret"}')).toBe(
			`{"private_key":"${MARKER}"}`,
		)
		expect(scrubSecretAssignments(`token=${"[REDACTED-GENERIC_SECRET]"}suffix`)).toBe(`token=${MARKER}`)
		const markersOnly = "token=[REDACTED-GENERIC_SECRET]"
		expect(scrubSecretAssignments(`password="[REDACTED-ONE] [REDACTED-TWO]"`)).toBe(
			`password="[REDACTED-ONE] [REDACTED-TWO]"`,
		)
		expect(scrubSecretAssignments(markersOnly)).toBe(markersOnly)
	})

	it("redacts secret-looking command-line flags and their quoted values", () => {
		expect(scrubSecretAssignments("--password hunter2 --token abc --api-key k")).toBe(
			`--password ${MARKER} --token ${MARKER} --api-key ${MARKER}`,
		)
		expect(scrubSecretAssignments(`--password "hunter 2" --token 'abc'`)).toBe(
			`--password "${MARKER}" --token '${MARKER}'`,
		)
		expect(scrubSecretAssignments("--max-tokens 4096 --token $TOKEN --password --other value")).toBe(
			"--max-tokens 4096 --token $TOKEN --password --other value",
		)
	})

	it("redacts user passwords after the first colon except numeric user mappings", () => {
		expect(scrubSecretAssignments("curl -u bob:hunter2 --user alice:secret --proxy-user bob:abc")).toBe(
			`curl -u bob:${MARKER} --user alice:${MARKER} --proxy-user bob:${MARKER}`,
		)
		expect(scrubSecretAssignments("curl -u 'bob:hunter 2' --user \"alice:secret\"")).toBe(
			`curl -u 'bob:${MARKER}' --user "alice:${MARKER}"`,
		)
		expect(scrubSecretAssignments("docker run -u 1000:1000")).toBe("docker run -u 1000:1000")
	})

	it("redacts netrc passwords following a login on the same or later lines", () => {
		expect(scrubSecretAssignments("machine example.com login alice password hunter2")).toBe(
			`machine example.com login alice password ${MARKER}`,
		)
		expect(scrubSecretAssignments("machine example.com\n login alice\n password hunter")).toBe(
			`machine example.com\n login alice\n password ${MARKER}`,
		)
		expect(scrubSecretAssignments("login alice\npassword\nsecret")).toBe(`login alice\npassword\n${MARKER}`)
	})

	it("applies the letter-and-digit rule to spaced unquoted values", () => {
		expect(scrubSecretAssignments("password = hunter2")).toBe(`password = ${MARKER}`)
		expect(scrubSecretAssignments("password = hunter")).toBe("password = hunter")
	})

	it("runs in linear time on pathological input", () => {
		for (const sample of ["token-", '"', "\\", "a=", "password"]) {
			const input = sample.repeat(Math.ceil(200_000 / sample.length)).slice(0, 200_000)
			const started = Date.now()
			scrubSecretAssignments(input)
			expect(Date.now() - started, sample).toBeLessThan(1000)
		}
	})
})

describe("scrubPrivateKeys", () => {
	it("removes complete generated RSA and EC private keys in plain and JSON text", () => {
		const publicKeyEncoding = { type: "spki", format: "pem" } as const
		const keys = [
			generateKeyPairSync("rsa", {
				modulusLength: 2048,
				publicKeyEncoding,
				privateKeyEncoding: { type: "pkcs8", format: "pem" },
			}).privateKey,
			generateKeyPairSync("rsa", {
				modulusLength: 2048,
				publicKeyEncoding,
				privateKeyEncoding: { type: "pkcs1", format: "pem" },
			}).privateKey,
			generateKeyPairSync("ec", {
				namedCurve: "P-256",
				publicKeyEncoding,
				privateKeyEncoding: { type: "pkcs8", format: "pem" },
			}).privateKey,
			generateKeyPairSync("ec", {
				namedCurve: "P-256",
				publicKeyEncoding,
				privateKeyEncoding: { type: "sec1", format: "pem" },
			}).privateKey,
		]
		for (const key of keys) {
			for (const input of [key, JSON.stringify({ private_key: key })]) {
				const cleaned = scrubPrivateKeys(input)
				expect(cleaned).toContain(PRIVATE_KEY_MARKER)
				expect(cleaned).not.toContain("PRIVATE KEY-----")
				for (const bodyLine of privateKeyBodyLines(key)) expect(cleaned).not.toContain(bodyLine)
			}
		}
	})

	it("handles all private-key labels, escaped line breaks, prefixes, and missing end lines", () => {
		for (const label of [
			"PRIVATE KEY",
			"RSA PRIVATE KEY",
			"EC PRIVATE KEY",
			"OPENSSH PRIVATE KEY",
			"ENCRYPTED PRIVATE KEY",
			"PGP PRIVATE KEY BLOCK",
		]) {
			const begin = `${"-".repeat(5)}BEGIN ${label}${"-".repeat(5)}`
			const plain = `${begin}\nprivate-body-${label}\n-----END ${label}-----`
			const variants = [
				plain,
				plain.replaceAll("\n", "\\n"),
				plain.replaceAll("\n", "\\\\n"),
				plain.replaceAll("\n", "\\\\\\\\n"),
				plain
					.split("\n")
					.map((line, index) => `${index + 1}: ${line}`)
					.join("\n"),
				plain
					.split("\n")
					.map((line) => `+ ${line}`)
					.join("\n"),
			]
			for (const input of variants) {
				const cleaned = scrubPrivateKeys(input)
				expect(cleaned).toContain(PRIVATE_KEY_MARKER)
				expect(cleaned).not.toContain(`private-body-${label}`)
				expect(cleaned).not.toContain(begin)
			}
		}
		const unterminated = `before ${"-".repeat(5)}BEGIN ENCRYPTED PRIVATE KEY${"-".repeat(5)}\\nmissing-end-body`
		expect(scrubPrivateKeys(unterminated)).toBe(`before ${PRIVATE_KEY_MARKER}`)
	})

	it("removes generated private keys missing their begin lines in plain and JSON text", () => {
		const key = generateKeyPairSync("rsa", {
			modulusLength: 2048,
			publicKeyEncoding: { type: "spki", format: "pem" },
			privateKeyEncoding: { type: "pkcs8", format: "pem" },
		}).privateKey
		const truncated = key.slice(Math.floor(key.length / 2))
		for (const input of [truncated, JSON.stringify({ private_key: truncated })]) {
			const cleaned = scrubPrivateKeys(input)
			expect(cleaned).toContain(PRIVATE_KEY_MARKER)
			expect(cleaned).not.toContain("PRIVATE KEY-----")
			for (const bodyLine of privateKeyBodyLines(truncated)) expect(cleaned).not.toContain(bodyLine)
		}
	})

	it("starts unmatched end redaction after the previous replaced block", () => {
		const complete = `${"-".repeat(5)}BEGIN PRIVATE KEY${"-".repeat(5)}\ncomplete-body\n-----END PRIVATE KEY-----`
		const truncated = "\ntruncated-body\n-----END PRIVATE KEY-----\nafter"
		expect(scrubPrivateKeys(`before\n${complete}${truncated}`)).toBe(
			`before\n${PRIVATE_KEY_MARKER}${PRIVATE_KEY_MARKER}\nafter`,
		)
	})

	it("leaves certificates and public keys unchanged", () => {
		const input = [
			"-----BEGIN CERTIFICATE-----\ncertificate-body\n-----END CERTIFICATE-----",
			`${"-".repeat(5)}BEGIN PUBLIC KEY${"-".repeat(5)}\npublic-body\n-----END PUBLIC KEY-----`,
		].join("\n")
		expect(scrubPrivateKeys(input)).toBe(input)
	})

	it("runs in linear time on repeated markers and incomplete boundary text", () => {
		for (const sample of [PRIVATE_KEY_MARKER, `${"-".repeat(5)}BEGIN `, "-----END PRIVATE KEY-----"]) {
			const input = sample.repeat(Math.ceil(200_000 / sample.length)).slice(0, 200_000)
			const started = Date.now()
			scrubPrivateKeys(input)
			expect(Date.now() - started, sample).toBeLessThan(1000)
		}
	})
})
