import { describe, expect, it } from "vitest"
import { EgressBlockedError, formatBlockedMessage, OPT_IN_HINT } from "./errors.js"

describe("formatBlockedMessage", () => {
	it("formats a name that resolves to a private address with the opt-in hint", () => {
		const message = formatBlockedMessage({
			host: "intranet.example.com",
			address: "10.0.0.5",
			reason: "private network",
			optInHelps: true,
		})

		expect(message).toBe(`Blocked: "intranet.example.com" resolves to 10.0.0.5 (private network).\n${OPT_IN_HINT}`)
	})

	it("opt-in hint names the command for the user and tells the model not to run it", () => {
		expect(OPT_IN_HINT).toContain("`kimchi config set webFetch.allowPrivateNetworks true`")
		expect(OPT_IN_HINT).toContain("Ask the user. Do not change this setting yourself.")
	})

	it("formats an always-blocked address without the opt-in hint", () => {
		const message = formatBlockedMessage({
			host: "metadata.attacker.example",
			address: "169.254.169.254",
			reason: "link-local / cloud metadata",
			optInHelps: false,
		})

		expect(message).toBe(
			'Blocked: "metadata.attacker.example" resolves to 169.254.169.254 (link-local / cloud metadata).\nweb_fetch never reaches this address.',
		)
	})

	it("formats a literal IP without 'resolves to'", () => {
		expect(
			formatBlockedMessage({
				host: "10.0.0.5",
				address: "10.0.0.5",
				reason: "private network",
				optInHelps: true,
			}),
		).toBe(`Blocked: 10.0.0.5 (private network).\n${OPT_IN_HINT}`)

		expect(
			formatBlockedMessage({
				host: "[::1]",
				address: "::1",
				reason: "loopback",
				optInHelps: true,
			}),
		).toBe(`Blocked: ::1 (loopback).\n${OPT_IN_HINT}`)
	})

	it("formats a hostname rule without an address", () => {
		expect(
			formatBlockedMessage({
				host: "localhost",
				reason: "local hostname",
				optInHelps: true,
			}),
		).toBe(`Blocked: "localhost" (local hostname).\n${OPT_IN_HINT}`)
	})

	it("formats a redirect hop", () => {
		const message = formatBlockedMessage(
			{
				host: "x.test",
				address: "10.0.0.5",
				reason: "private network",
				optInHelps: true,
			},
			{ redirectURL: "http://x.test/next" },
		)

		expect(message.startsWith('redirect to "http://x.test/next" blocked: "x.test" resolves to')).toBe(true)
	})
})

describe("EgressBlockedError", () => {
	it("EgressBlockedError carries the block and the formatted message", () => {
		const block = {
			host: "localhost",
			reason: "local hostname",
			optInHelps: true,
		}
		const error = new EgressBlockedError(block)

		expect(error.block).toBe(block)
		expect(error.message).toBe(`Blocked: "localhost" (local hostname).\n${OPT_IN_HINT}`)
	})
})
