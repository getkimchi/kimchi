import { describe, expect, it } from "vitest"
import { ADDRESS_TABLE } from "./egress/__fixtures__/address-table.js"
import { OPT_IN_HINT } from "./egress/errors.js"
import type { EgressPolicy } from "./egress/policy.js"
import { validateURL } from "./url-validator.js"

const PUBLIC_ONLY: EgressPolicy = { allowPrivateNetworks: false }
const PRIVATE_NETWORKS: EgressPolicy = { allowPrivateNetworks: true }

describe("validateURL", () => {
	it.each(ADDRESS_TABLE)("pre-check agrees with the policy for $host", (row) => {
		for (const [policy, expected] of [
			[PUBLIC_ONLY, row.publicOnly],
			[PRIVATE_NETWORKS, row.optIn],
		] as const) {
			const result = validateURL(`http://${row.host}/`, policy)
			expect(result.valid).toBe(expected === "allow")
			if (!result.valid) {
				expect(result.error).toContain("Blocked:")
				expect(result.error).toContain(row.reason)
			}
		}
	})

	it("a blocked literal IP message has the opt-in hint", () => {
		const result = validateURL("http://10.0.0.5/", PUBLIC_ONLY)

		expect(result).toEqual({
			valid: false,
			error: `Blocked: 10.0.0.5 (private network).\n${OPT_IN_HINT}`,
		})
	})

	it("an always-blocked address has no opt-in hint", () => {
		const result = validateURL("http://169.254.169.254/", PUBLIC_ONLY)

		expect(result).toEqual({
			valid: false,
			error: "Blocked: 169.254.169.254 (link-local / cloud metadata).\nweb_fetch never reaches this address.",
		})
	})

	describe("valid URLs", () => {
		it("accepts http URL", () => {
			const result = validateURL("http://example.com", PUBLIC_ONLY)
			expect(result.valid).toBe(true)
			if (result.valid) {
				expect(result.url.href).toBe("http://example.com/")
			}
		})

		it("accepts https URL", () => {
			const result = validateURL("https://example.com/path?q=1#frag", PUBLIC_ONLY)
			expect(result.valid).toBe(true)
			if (result.valid) {
				expect(result.url.href).toBe("https://example.com/path?q=1#frag")
			}
		})

		it("accepts URL with port", () => {
			const result = validateURL("https://example.com:8080/page", PUBLIC_ONLY)
			expect(result.valid).toBe(true)
		})

		it("accepts public IP address", () => {
			const result = validateURL("http://8.8.8.8", PUBLIC_ONLY)
			expect(result.valid).toBe(true)
		})

		it("accepts 172.x address outside private range", () => {
			const result = validateURL("http://172.15.0.1", PUBLIC_ONLY)
			expect(result.valid).toBe(true)
		})

		it("accepts 172.32.x address outside private range", () => {
			const result = validateURL("http://172.32.0.1", PUBLIC_ONLY)
			expect(result.valid).toBe(true)
		})
	})

	describe("invalid URLs", () => {
		it("rejects malformed URL", () => {
			const result = validateURL("not-a-url", PUBLIC_ONLY)
			expect(result.valid).toBe(false)
			if (!result.valid) {
				expect(result.error).toContain("Invalid URL")
			}
		})

		it("rejects empty string", () => {
			const result = validateURL("", PUBLIC_ONLY)
			expect(result.valid).toBe(false)
		})

		it("rejects URL without scheme", () => {
			const result = validateURL("example.com", PUBLIC_ONLY)
			expect(result.valid).toBe(false)
		})
	})

	describe("blocked schemes", () => {
		it("rejects ftp scheme", () => {
			const result = validateURL("ftp://example.com/file", PUBLIC_ONLY)
			expect(result.valid).toBe(false)
			if (!result.valid) {
				expect(result.error).toContain("Unsupported scheme")
				expect(result.error).toContain("ftp")
			}
		})

		it("rejects file scheme", () => {
			const result = validateURL("file:///etc/passwd", PUBLIC_ONLY)
			expect(result.valid).toBe(false)
			if (!result.valid) {
				expect(result.error).toContain("Unsupported scheme")
			}
		})

		it("rejects javascript scheme", () => {
			const result = validateURL("javascript:alert(1)", PUBLIC_ONLY)
			expect(result.valid).toBe(false)
		})

		it("rejects data scheme", () => {
			const result = validateURL("data:text/html,<h1>Hi</h1>", PUBLIC_ONLY)
			expect(result.valid).toBe(false)
		})
	})

	describe("SSRF protection — private IPv4 ranges", () => {
		it("blocks 10.0.0.0/8", () => {
			const result = validateURL("http://10.0.0.1", PUBLIC_ONLY)
			expect(result.valid).toBe(false)
			if (!result.valid) {
				expect(result.error).toContain("Blocked:")
				expect(result.error).toContain("private network")
			}
		})

		it("blocks 10.255.255.255", () => {
			const result = validateURL("http://10.255.255.255", PUBLIC_ONLY)
			expect(result.valid).toBe(false)
		})

		it("blocks 127.0.0.0/8 (loopback)", () => {
			const result = validateURL("http://127.0.0.1", PUBLIC_ONLY)
			expect(result.valid).toBe(false)
			if (!result.valid) {
				expect(result.error).toContain("loopback")
			}
		})

		it("blocks 127.0.0.2", () => {
			const result = validateURL("http://127.0.0.2", PUBLIC_ONLY)
			expect(result.valid).toBe(false)
		})

		it("blocks 169.254.0.0/16 (link-local)", () => {
			const result = validateURL("http://169.254.1.1", PUBLIC_ONLY)
			expect(result.valid).toBe(false)
			if (!result.valid) {
				expect(result.error).toContain("link-local")
			}
		})

		it("blocks 192.168.0.0/16", () => {
			const result = validateURL("http://192.168.1.1", PUBLIC_ONLY)
			expect(result.valid).toBe(false)
			if (!result.valid) {
				expect(result.error).toContain("private network")
			}
		})

		it("blocks 172.16.0.0/12 (172.16.x.x)", () => {
			const result = validateURL("http://172.16.0.1", PUBLIC_ONLY)
			expect(result.valid).toBe(false)
			if (!result.valid) {
				expect(result.error).toContain("private network")
			}
		})

		it("blocks 172.31.255.255 (top of 172.16/12 range)", () => {
			const result = validateURL("http://172.31.255.255", PUBLIC_ONLY)
			expect(result.valid).toBe(false)
		})

		it("blocks 172.20.0.1", () => {
			const result = validateURL("http://172.20.0.1", PUBLIC_ONLY)
			expect(result.valid).toBe(false)
		})
	})

	describe("SSRF protection — localhost", () => {
		it("blocks localhost", () => {
			const result = validateURL("http://localhost", PUBLIC_ONLY)
			expect(result.valid).toBe(false)
			if (!result.valid) {
				expect(result.error).toContain("localhost")
			}
		})

		it("blocks localhost with port", () => {
			const result = validateURL("http://localhost:3000", PUBLIC_ONLY)
			expect(result.valid).toBe(false)
		})

		it("blocks localhost.localdomain", () => {
			const result = validateURL("http://localhost.localdomain", PUBLIC_ONLY)
			expect(result.valid).toBe(false)
		})
	})

	describe("SSRF protection — cloud metadata endpoints", () => {
		it("blocks AWS/GCP metadata endpoint 169.254.169.254", () => {
			const result = validateURL("http://169.254.169.254/latest/meta-data/", PUBLIC_ONLY)
			expect(result.valid).toBe(false)
			if (!result.valid) {
				expect(result.error).toContain("Blocked:")
			}
		})

		it("blocks GCP metadata.google.internal", () => {
			const result = validateURL("http://metadata.google.internal/computeMetadata/v1/", PUBLIC_ONLY)
			expect(result.valid).toBe(false)
			if (!result.valid) {
				expect(result.error).toContain("cloud metadata")
			}
		})
	})

	describe("SSRF protection — IPv6", () => {
		it("blocks ::1 (IPv6 loopback)", () => {
			const result = validateURL("http://[::1]/", PUBLIC_ONLY)
			expect(result.valid).toBe(false)
			if (!result.valid) {
				expect(result.error).toContain("loopback")
			}
		})

		it("blocks fc00:: (unique-local)", () => {
			const result = validateURL("http://[fc00::1]/", PUBLIC_ONLY)
			expect(result.valid).toBe(false)
		})

		it("blocks fd00:: (unique-local)", () => {
			const result = validateURL("http://[fd12:3456::1]/", PUBLIC_ONLY)
			expect(result.valid).toBe(false)
		})

		it("blocks IPv4-mapped IPv6 loopback ::ffff:127.0.0.1", () => {
			const result = validateURL("http://[::ffff:127.0.0.1]/", PUBLIC_ONLY)
			expect(result.valid).toBe(false)
			if (!result.valid) {
				expect(result.error).toContain("Blocked:")
			}
		})

		it("blocks IPv4-mapped IPv6 private ::ffff:10.0.0.1", () => {
			const result = validateURL("http://[::ffff:10.0.0.1]/", PUBLIC_ONLY)
			expect(result.valid).toBe(false)
		})

		it("allows IPv4-mapped IPv6 public address", () => {
			const result = validateURL("http://[::ffff:8.8.8.8]/", PUBLIC_ONLY)
			expect(result.valid).toBe(true)
		})
	})
})
