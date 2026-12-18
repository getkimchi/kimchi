import { RemoteAuthError, RemoteQuotaError } from "../../sandbox/cloud/types.js"
import { ConnectError } from "./sessions/connect.js"
import { RemoteSshError } from "./sessions/remote-ssh.js"
import type { FailureReason } from "./telemetry-events.js"
import { isReadinessTimeout } from "./wizard/errors.js"

/**
 * Reduces an error to a fixed code. The user-facing errors wrap the original
 * one, so the whole cause chain is read. `signal` tells an abort from a
 * failure, because some helpers report an abort as a network error.
 */
export function failureReason(err: unknown, signal?: AbortSignal): FailureReason {
	if (signal?.aborted) return "aborted"
	for (let current = err; current instanceof Error; current = current.cause) {
		if (current.name === "AbortError") return "aborted"
		if (current instanceof RemoteQuotaError) return "quota"
		if (current instanceof RemoteAuthError) return "auth"
		if (current instanceof RemoteSshError) return "ssh"
		if (isReadinessTimeout(current)) return "not_ready"
		if (current instanceof ConnectError && current.kind === "not-ready") return "not_ready"
	}
	return "other"
}
