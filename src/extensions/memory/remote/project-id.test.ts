import { describe, expect, it } from "vitest"
import {
	canonicalOriginId,
	isValidRemoteProjectId,
	isValidRemoteProjectKey,
	MACHINE_PROJECT_PREFIX,
	readMachineId,
	remoteProjectKey,
	repoDirectoryId,
	resolveRemoteProjectId,
} from "./project-id.js"

describe("git project identity", () => {
	it("uses the origin owner[/group]/name", () => {
		expect(canonicalOriginId("git@gitlab.com:castai/kimchi/kimchi.git")).toBe("castai/kimchi/kimchi")
		expect(canonicalOriginId("https://github.com/castai/kimchi-dev.git")).toBe("castai/kimchi-dev")
	})

	it("prefers the git id over the machine fallback", () => {
		const id = resolveRemoteProjectId("/tmp/anywhere", {
			gitProjectId: () => "castai/kimchi",
			machineId: () => "machine-secret",
		})
		expect(id).toBe("castai/kimchi")
	})

	it("rejects an invalid git id and falls back instead of sending it", () => {
		const id = resolveRemoteProjectId("/tmp/anywhere", {
			gitProjectId: () => "not a valid/id",
			machineId: () => "machine-1",
		})
		expect(id).toMatch(/^local\/[0-9a-f]{12}\/[0-9a-f]{12}$/)
	})
})

describe("explicit workspace selector", () => {
	it("uses KIMCHI_REMOTE_PROJECT_ID when set", () => {
		const previous = process.env.KIMCHI_REMOTE_PROJECT_ID
		process.env.KIMCHI_REMOTE_PROJECT_ID = "bench/06f04340"
		try {
			expect(resolveRemoteProjectId("/tmp/x", { gitProjectId: () => "castai/kimchi", machineId: () => "m" })).toBe(
				"bench/06f04340",
			)
		} finally {
			if (previous === undefined) delete process.env.KIMCHI_REMOTE_PROJECT_ID
			else process.env.KIMCHI_REMOTE_PROJECT_ID = previous
		}
	})

	it("refuses an invalid explicit selector instead of falling back", () => {
		const previous = process.env.KIMCHI_REMOTE_PROJECT_ID
		process.env.KIMCHI_REMOTE_PROJECT_ID = "not valid/id"
		try {
			expect(resolveRemoteProjectId("/tmp/x", { gitProjectId: () => "castai/kimchi", machineId: () => "m" })).toBeNull()
		} finally {
			if (previous === undefined) delete process.env.KIMCHI_REMOTE_PROJECT_ID
			else process.env.KIMCHI_REMOTE_PROJECT_ID = previous
		}
	})
})

describe("machine + path fallback", () => {
	it("is deterministic for the same machine and path", () => {
		const a = resolveRemoteProjectId("/tmp/workspace", { gitProjectId: () => null, machineId: () => "m-1" })
		const b = resolveRemoteProjectId("/tmp/workspace", { gitProjectId: () => null, machineId: () => "m-1" })
		expect(a).toBe(b)
		expect(a).toMatch(/^local\/[0-9a-f]{12}\/[0-9a-f]{12}$/)
	})

	it("separates machines and paths", () => {
		const base = resolveRemoteProjectId("/tmp/workspace", { gitProjectId: () => null, machineId: () => "m-1" })
		expect(resolveRemoteProjectId("/tmp/workspace", { gitProjectId: () => null, machineId: () => "m-2" })).not.toBe(
			base,
		)
		expect(resolveRemoteProjectId("/tmp/other", { gitProjectId: () => null, machineId: () => "m-1" })).not.toBe(base)
	})

	it("never puts the raw machine id or path on the wire", () => {
		const id = resolveRemoteProjectId("/Users/mike/secret-project", {
			gitProjectId: () => null,
			machineId: () => "IOPlatformUUID-SECRET",
		})
		expect(id).not.toContain("SECRET")
		expect(id).not.toContain("mike")
		expect(id).not.toContain("secret-project")
		expect(id?.startsWith(`${MACHINE_PROJECT_PREFIX}/`)).toBe(true)
	})

	it("returns null rather than an empty id when no machine identity exists", () => {
		expect(resolveRemoteProjectId("/tmp/x", { gitProjectId: () => null, machineId: () => "  " })).toBeNull()
	})
})

describe("opaque lookup project key", () => {
	it("matches the backend ProjectKey vector", () => {
		expect(remoteProjectKey("11111111-1111-1111-1111-111111111111", "castai/kimchi")).toBe(
			"v1_JsnYK-p6ei6sugfiuKPN_nRHMQdeh1nkk3RqIoHffsc",
		)
	})

	it("is a well-formed key and rejects raw project names", () => {
		const key = remoteProjectKey("11111111-1111-1111-1111-111111111111", "castai/kimchi")
		expect(isValidRemoteProjectKey(key)).toBe(true)
		expect(isValidRemoteProjectKey("castai/kimchi")).toBe(false)
		expect(() => remoteProjectKey("", "castai/kimchi")).toThrow(/organization/)
		expect(() => remoteProjectKey("11111111-1111-1111-1111-111111111111", "a/b/c/d/e")).toThrow(/invalid canonical/)
	})
})

describe("server-compatible validation", () => {
	it("accepts canonical ids up to four segments", () => {
		expect(isValidRemoteProjectId("castai/kimchi")).toBe(true)
		expect(isValidRemoteProjectId("castai/group/sub/name")).toBe(true)
		expect(isValidRemoteProjectId("local/abcdef123456/abcdef123456")).toBe(true)
	})

	it("rejects empty, traversal, malformed and over-long ids", () => {
		expect(isValidRemoteProjectId("")).toBe(false)
		expect(isValidRemoteProjectId("a//b")).toBe(false)
		expect(isValidRemoteProjectId("../etc")).toBe(false)
		expect(isValidRemoteProjectId("a/b/c/d/e")).toBe(false)
		expect(isValidRemoteProjectId("has space/name")).toBe(false)
		expect(isValidRemoteProjectId("a".repeat(300))).toBe(false)
	})

	it("derives a directory fallback for a repo without an origin", () => {
		expect(repoDirectoryId("/tmp/kimchi")).toBe("kimchi")
	})

	it("can read a real machine id on this host", () => {
		expect(readMachineId().length).toBeGreaterThan(0)
	})
})
