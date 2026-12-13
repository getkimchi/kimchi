import { describe, expect, it } from "vitest"
import { RemoteAuthError, RemoteNetworkError, RemoteQuotaError } from "../../../sandbox/cloud/types.js"
import { CREDENTIAL_GONE_MESSAGE, createErrorMessage, isReadinessTimeout, startErrorMessage } from "./errors.js"

const TIMEOUT = new RemoteNetworkError("Workspace did not become ready within 600s (last probe: HTTP 503)")
const NOT_READY = "The workspace did not start in time. Try again from /remote-workspaces."

describe("createErrorMessage", () => {
	it("maps a quota error to the workspace limit message", () => {
		const err = new RemoteQuotaError("Unable to provision workspace: user CPU limit exceeded", 429)
		expect(createErrorMessage(err)).toBe("You've reached your workspace limit: user CPU limit exceeded.")
	})

	it("does not double the full stop of a quota detail", () => {
		const err = new RemoteQuotaError("Unable to provision workspace: limit reached.", 429)
		expect(createErrorMessage(err)).toBe("You've reached your workspace limit: limit reached.")
	})

	it("keeps a quota message without the usual prefix", () => {
		expect(createErrorMessage(new RemoteQuotaError("too many", 429))).toBe(
			"You've reached your workspace limit: too many.",
		)
	})

	it.each([403, 409])("shows the server message for %i and asks for an admin or another template", (status) => {
		const err = new RemoteAuthError("Forbidden - generic", status, "workspace template is required")
		expect(createErrorMessage(err)).toBe("Workspace template is required. Ask an admin, or pick another template.")
	})

	it("falls back to the generic message when the server sent none", () => {
		const err = new RemoteAuthError("Forbidden - your API key does not have permission. https://x", 403)
		expect(createErrorMessage(err)).toBe(
			"Forbidden - your API key does not have permission. https://x. Ask an admin, or pick another template.",
		)
	})

	it("keeps a server message that already ends a sentence", () => {
		const err = new RemoteAuthError("x", 409, "Creation is disabled!")
		expect(createErrorMessage(err)).toBe("Creation is disabled! Ask an admin, or pick another template.")
	})

	it("says a selected credential is gone for a rejected secret mapping", () => {
		const err = new RemoteAuthError("Forbidden", 403, "secret mapping is not effective for caller")
		expect(createErrorMessage(err)).toBe(
			"A selected credential is no longer available. Refresh the list on the Credentials step.",
		)
		expect(CREDENTIAL_GONE_MESSAGE).toBe(createErrorMessage(err))
	})

	it("keeps the generic message when a 409 mentions a secret mapping", () => {
		const err = new RemoteAuthError("Conflict", 409, "secret mapping conflict")
		expect(createErrorMessage(err)).toBe("Secret mapping conflict. Ask an admin, or pick another template.")
	})

	it("maps a readiness timeout", () => {
		expect(createErrorMessage(TIMEOUT)).toBe(NOT_READY)
	})

	it.each([
		["another auth error", new RemoteAuthError("Invalid API key", 401)],
		["a network error", new RemoteNetworkError("HTTP 500 from https://x")],
		["a plain error", new Error("boom")],
	])("wraps %s", (_label, err) => {
		expect(createErrorMessage(err)).toBe(`Could not create the workspace: ${err.message}`)
	})

	it("wraps a thrown non-error", () => {
		expect(createErrorMessage("oops")).toBe("Could not create the workspace: oops")
	})
})

describe("startErrorMessage", () => {
	it("maps a readiness timeout", () => {
		expect(startErrorMessage(TIMEOUT)).toBe(NOT_READY)
	})

	it("says the workspace exists for any other error", () => {
		expect(startErrorMessage(new RemoteNetworkError("Missing uri"))).toBe(
			"The workspace was created, but kimchi could not reach it: Missing uri. Try again from /remote-workspaces.",
		)
	})
})

describe("isReadinessTimeout", () => {
	it("is true only for the readiness timeout", () => {
		expect(isReadinessTimeout(TIMEOUT)).toBe(true)
		expect(isReadinessTimeout(new RemoteNetworkError("Aborted while waiting for workspace to become ready"))).toBe(
			false,
		)
		expect(isReadinessTimeout(new Error("Workspace did not become ready within 600s"))).toBe(false)
	})
})
