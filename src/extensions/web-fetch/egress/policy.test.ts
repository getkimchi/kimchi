import { describe, expect, it } from "vitest"
import { ADDRESS_TABLE, type AddressRow, urlHostOf } from "./__fixtures__/address-table.js"
import { type AddressVerdict, checkAddress, checkHostname, type EgressPolicy } from "./policy.js"

const PUBLIC_ONLY: EgressPolicy = { allowPrivateNetworks: false }
const PRIVATE_NETWORKS: EgressPolicy = { allowPrivateNetworks: true }

function verdictFor(row: AddressRow, policy: EgressPolicy): AddressVerdict | undefined {
	return /^[a-z]/i.test(row.host) ? checkHostname(row.host, policy) : checkAddress(urlHostOf(row), policy)
}

function expectVerdict(row: AddressRow, policy: EgressPolicy, expected: "allow" | "block"): void {
	const verdict = verdictFor(row, policy)
	expect(verdict).toBeDefined()
	expect(verdict?.allowed).toBe(expected === "allow")
	if (expected === "block") {
		expect(verdict).toMatchObject({ allowed: false, reason: row.reason })
	}
}

function octets(v4: string): number[] {
	return v4.split(".").map(Number)
}

function hex16(high: number, low: number): string {
	return ((high << 8) | low).toString(16)
}

function sixToFour(v4: string): string {
	const [a, b, c, d] = octets(v4)
	return `2002:${hex16(a, b)}:${hex16(c, d)}::`
}

describe("checkAddress and checkHostname", () => {
	it.each(ADDRESS_TABLE)("public-only policy: $host → $publicOnly", (row) => {
		expectVerdict(row, PUBLIC_ONLY, row.publicOnly)
	})

	it.each(ADDRESS_TABLE)("private-networks opt-in: $host → $optIn", (row) => {
		expectVerdict(row, PRIVATE_NETWORKS, row.optIn)
	})

	it("judges IPv4-mapped, NAT64 and 6to4 addresses by the IPv4 address they carry", () => {
		expect(checkAddress("64:ff9b::a00:5", PUBLIC_ONLY)).toMatchObject({
			allowed: false,
			reason: "private network",
		})
		expect(checkAddress("64:ff9b::a00:5", PRIVATE_NETWORKS)).toEqual({ allowed: true })

		expect(checkAddress("64:ff9b::808:808", PUBLIC_ONLY)).toEqual({ allowed: true })
		expect(checkAddress("64:ff9b::808:808", PRIVATE_NETWORKS)).toEqual({ allowed: true })

		expect(checkAddress("::ffff:a9fe:a9fe", PUBLIC_ONLY)).toMatchObject({
			allowed: false,
			reason: "link-local / cloud metadata",
		})
		expect(checkAddress("::ffff:a9fe:a9fe", PRIVATE_NETWORKS)).toMatchObject({
			allowed: false,
			reason: "link-local / cloud metadata",
		})
	})

	describe("NAT64 and 6to4 addresses take the verdict of the IPv4 address they carry", () => {
		const forms = [
			{ name: "NAT64 /96", wrap: (v4: string) => `64:ff9b::${v4}` },
			{ name: "6to4", wrap: (v4: string) => sixToFour(v4) },
		]
		const carriedCases = [
			"93.184.215.14",
			"8.8.8.8",
			"10.0.0.5",
			"192.168.1.1",
			"127.0.0.1",
			"100.64.0.1",
			"169.254.169.254",
			"0.0.0.0",
			"255.255.255.255",
			"224.0.0.1",
			"198.18.0.1",
		]

		for (const { name, wrap } of forms) {
			it.each(carriedCases)(`${name} carrying %s matches the plain IPv4 verdict`, (v4) => {
				for (const policy of [PUBLIC_ONLY, PRIVATE_NETWORKS]) {
					expect(checkAddress(wrap(v4), policy)).toEqual(checkAddress(v4, policy))
				}
			})
		}

		it("allows a public carried IPv4 with and without the opt-in", () => {
			for (const ip of ["64:ff9b::5db8:d70e", "2002:5db8:d70e::1"]) {
				expect(checkAddress(ip, PUBLIC_ONLY)).toEqual({ allowed: true })
				expect(checkAddress(ip, PRIVATE_NETWORKS)).toEqual({ allowed: true })
			}
		})

		it("blocks a private or loopback carried IPv4 unless the opt-in is on, and says the opt-in helps", () => {
			for (const [ip, reason] of [
				["64:ff9b::a00:5", "private network"],
				["2002:c0a8:101::", "private network"],
				["64:ff9b::7f00:1", "loopback"],
				["2002:7f00:1::", "loopback"],
			]) {
				expect(checkAddress(ip, PUBLIC_ONLY)).toEqual({ allowed: false, reason, optInHelps: true })
				expect(checkAddress(ip, PRIVATE_NETWORKS)).toEqual({ allowed: true })
			}
		})

		it("always blocks a carried cloud metadata address, and the opt-in does not help", () => {
			for (const ip of ["64:ff9b::a9fe:a9fe", "2002:a9fe:a9fe::"]) {
				for (const policy of [PUBLIC_ONLY, PRIVATE_NETWORKS]) {
					expect(checkAddress(ip, policy)).toEqual({
						allowed: false,
						reason: "link-local / cloud metadata",
						optInHelps: false,
					})
				}
			}
		})

		it("never uses the old transition-address reason", () => {
			for (const v4 of carriedCases) {
				for (const policy of [PUBLIC_ONLY, PRIVATE_NETWORKS]) {
					expect(checkAddress(`64:ff9b::${v4}`, policy)).not.toMatchObject({ reason: "IPv6 transition address" })
				}
			}
		})
	})

	describe("NAT64 local-use prefix 64:ff9b:1::/48", () => {
		it("blocks the NAT64 local-use prefix even with the opt-in, because its IPv4 layout is unknown", () => {
			expect(checkAddress("64:ff9b:1:aaaa::7f00:1", PRIVATE_NETWORKS)).toEqual({
				allowed: false,
				reason: "NAT64 local-use address",
				optInHelps: false,
			})
		})

		it("blocks every address in the /48 with the same verdict, including ones that look public", () => {
			for (const ip of [
				"64:ff9b:1::",
				"64:ff9b:1:5db8:d7:e00:808:808",
				"64:ff9b:1:aaaa::a00:1",
				"64:ff9b:1:aaaa::a9fe:a9fe",
				"64:ff9b:1:ffff:ffff:ffff:ffff:ffff",
			]) {
				for (const policy of [PUBLIC_ONLY, PRIVATE_NETWORKS]) {
					expect(checkAddress(ip, policy)).toEqual({
						allowed: false,
						reason: "NAT64 local-use address",
						optInHelps: false,
					})
				}
			}
		})
	})

	it("keeps Teredo, discard-only and documentation IPv6 ranges blocked with and without the opt-in", () => {
		for (const ip of ["2001::1", "2001:0:4136:e378::1", "100::1", "2001:db8::1"]) {
			for (const policy of [PUBLIC_ONLY, PRIVATE_NETWORKS]) {
				expect(checkAddress(ip, policy)).toEqual({ allowed: false, reason: "reserved address", optInHelps: false })
			}
		}
	})

	it("judges IPv4-mapped addresses by the IPv4 address they carry", () => {
		expect(checkAddress("::ffff:8.8.8.8", PUBLIC_ONLY)).toEqual({ allowed: true })
		expect(checkAddress("::ffff:10.0.0.5", PUBLIC_ONLY)).toEqual({
			allowed: false,
			reason: "private network",
			optInHelps: true,
		})
		expect(checkAddress("::ffff:10.0.0.5", PRIVATE_NETWORKS)).toEqual({ allowed: true })
		expect(checkAddress("::ffff:127.0.0.1", PUBLIC_ONLY)).toMatchObject({ allowed: false, reason: "loopback" })
	})

	it("treats IPv6 outside 2000::/3 as reserved, including IPv4-compatible forms", () => {
		for (const ip of ["::a9fe:a9fe", "::8.8.8.8"]) {
			expect(checkAddress(ip, PUBLIC_ONLY)).toMatchObject({ allowed: false, reason: "reserved address" })
			expect(checkAddress(ip, PRIVATE_NETWORKS)).toMatchObject({ allowed: false, reason: "reserved address" })
		}
	})

	it("covers IANA special-purpose ranges", () => {
		for (const ip of ["198.18.0.1", "192.0.0.1", "192.88.99.1", "64:ff9b:1::1"]) {
			expect(checkAddress(ip, PUBLIC_ONLY)).toMatchObject({ allowed: false })
		}
	})

	it("sets optInHelps only when the opt-in would allow the address", () => {
		expect(checkAddress("10.0.0.5", PUBLIC_ONLY)).toMatchObject({ optInHelps: true })
		expect(checkHostname("localhost", PUBLIC_ONLY)).toMatchObject({ optInHelps: true })
		expect(checkAddress("169.254.169.254", PUBLIC_ONLY)).toMatchObject({ optInHelps: false })
		for (const policy of [PUBLIC_ONLY, PRIVATE_NETWORKS]) {
			expect(checkAddress("64:ff9b:1:a9fe:a9:fe00:808:808", policy)).toEqual({
				allowed: false,
				reason: "NAT64 local-use address",
				optInHelps: false,
			})
		}
		expect(checkHostname("metadata.google.internal", PUBLIC_ONLY)).toMatchObject({ optInHelps: false })
		expect(checkAddress("0.0.0.0", PUBLIC_ONLY)).toMatchObject({ optInHelps: false })
	})

	it("matches hostname rules case-insensitively and with a trailing dot", () => {
		expect(checkHostname("LOCALHOST.", PUBLIC_ONLY)).toMatchObject({
			allowed: false,
			reason: "local hostname",
		})
		expect(checkHostname("Metadata.Google.Internal.", PUBLIC_ONLY)).toMatchObject({
			allowed: false,
			reason: "cloud metadata",
		})
		expect(checkHostname("printer.LOCAL.", PUBLIC_ONLY)).toMatchObject({
			allowed: false,
			reason: "local hostname",
		})
	})

	it("keeps blocking localhost.localdomain", () => {
		expect(checkHostname("localhost.localdomain", PUBLIC_ONLY)).toMatchObject({
			allowed: false,
			reason: "local hostname",
		})
	})

	it("returns no hostname verdict for ordinary names", () => {
		expect(checkHostname("example.com", PUBLIC_ONLY)).toBeUndefined()
	})

	it("checkAddress rejects a non-IP input", () => {
		expect(() => checkAddress("example.com", PUBLIC_ONLY)).toThrow(TypeError)
	})
})
