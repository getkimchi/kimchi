import { describe, expect, it } from "vitest"
import { RemoteAuthError, RemoteNetworkError, RemoteQuotaError } from "../../sandbox/cloud/types.js"
import { TeleportRefusal } from "../teleport/commands/errors.js"
import { failureReason } from "./failure-reason.js"
import { ConnectError } from "./sessions/connect.js"
import { RemoteSshError } from "./sessions/remote-ssh.js"

const timeout = new RemoteNetworkError("Workspace did not become ready within 600s (last probe: 503)")

describe("failureReason", () => {
	it.each([
		["quota", new RemoteQuotaError("CPU limit", 429)],
		["auth", new RemoteAuthError("HTTP 401", 401)],
		["ssh", new RemoteSshError("timeout", "ssh timed out")],
		["not_ready", timeout],
		["not_ready", new ConnectError("not-ready", "The workspace did not start in time")],
		["aborted", new DOMException("stopped", "AbortError")],
		["other", new RemoteNetworkError("HTTP 500")],
		["other", new Error("boom")],
		["other", "a string"],
		["other", undefined],
	] as const)("%s for %s", (reason, err) => {
		expect(failureReason(err)).toBe(reason)
	})

	it("reads the cause through every wrapper", () => {
		const quota = new RemoteQuotaError("CPU limit", 429)
		const wrapped = new TeleportRefusal("shown", { cause: new ConnectError("auth", "shown", { cause: quota }) })
		expect(failureReason(wrapped)).toBe("quota")
	})

	it("does not call a network failure during sign-in an auth failure", () => {
		expect(failureReason(new ConnectError("auth", "x", { cause: new RemoteNetworkError("HTTP 500") }))).toBe("other")
	})

	it("says aborted when the signal fired, whatever the error is", () => {
		const abort = new AbortController()
		expect(failureReason(timeout, abort.signal)).toBe("not_ready")
		abort.abort()
		expect(failureReason(timeout, abort.signal)).toBe("aborted")
	})
})
