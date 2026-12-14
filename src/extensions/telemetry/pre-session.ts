/**
 * Pre-session telemetry for CLI-level events that fire before the agent
 * session (and its SessionContext) are created.
 *
 * Uses the existing OTEL transport from `transport.ts` so payloads are
 * identical to in-session events (same resource attributes, same log-record
 * structure, same `client` attribute placement).
 *
 * Events: app_started, harness_launched, setup_aborted, setup_completed,
 * tools_setup_aborted, tool_configured, tools_setup_completed.
 *
 * Fire-and-forget: errors are swallowed. Callers should call `drain()` before
 * `process.exit()` to reduce the chance of truncated HTTP requests.
 */

import { getMe } from "../../api/me.js"
import type { TelemetryConfig } from "../../config.js"
import { ensureDeviceId } from "../../posthog-device.js"
import { captureTelemetryPolicyGate } from "../../telemetry-policy.js"
import { getOsMetadata } from "../../utils/os-metadata.js"
import { getDetectedVersion } from "../../utils.js"
import { sendLog } from "./transport.js"

// ---------------------------------------------------------------------------
// User identity cache — fetched once per process via /v1/me
// ---------------------------------------------------------------------------

let identityKey: string | undefined
let userFetched = false
let cachedUserEmail: string | undefined
let cachedUserId: string | undefined
let userFetchPromise: Promise<void> | undefined

/** @internal — exposed for testing only */
export function _resetUserCache(): void {
	identityKey = undefined
	userFetched = false
	cachedUserEmail = undefined
	cachedUserId = undefined
	userFetchPromise = undefined
}

function identityCredential(config: TelemetryConfig): string | undefined {
	const authorization = Object.entries(config.headers).find(([name]) => name.toLowerCase() === "authorization")?.[1]
	// Custom ingest credentials may not be a platform API key. Do not attach
	// the configured API key's identity to a send authenticated with another token.
	if (config.apiKey && authorization === `Bearer ${config.apiKey}`) return config.apiKey
}

/** Cached `/v1/me` ID for the send's credential only. Makes no network call. */
export function getCachedUserAccountUuid(config: TelemetryConfig): string | undefined {
	const apiKey = identityCredential(config)
	return apiKey !== undefined && identityKey === apiKey ? cachedUserId : undefined
}

function ensureUserIdentity(apiKey: string): Promise<void> {
	if (identityKey !== apiKey) {
		_resetUserCache()
		identityKey = apiKey
	}
	if (userFetched) return Promise.resolve()
	if (userFetchPromise) return userFetchPromise

	const request = getMe(apiKey, { signal: AbortSignal.timeout(3000) })
		.then((me) => {
			if (userFetchPromise !== request) return
			cachedUserEmail = me.email
			cachedUserId = me.id
		})
		.catch(() => {
			// best effort — telemetry continues without email/id
		})
		.finally(() => {
			if (userFetchPromise !== request) return
			userFetched = true
			userFetchPromise = undefined
		})

	userFetchPromise = request
	return request
}

// ---------------------------------------------------------------------------
// In-flight tracking for drain
// ---------------------------------------------------------------------------

const pending: Promise<void>[] = []

function track(p: Promise<void>): void {
	pending.push(p)
	p.finally(() => {
		const idx = pending.indexOf(p)
		if (idx >= 0) pending.splice(idx, 1)
	})
}

/**
 * Wait for all in-flight pre-session telemetry sends to settle.
 * Call before `process.exit()` to reduce truncated requests.
 * Times out after 3 seconds to avoid blocking shutdown indefinitely.
 */
export async function drain(): Promise<void> {
	if (pending.length === 0) return
	await Promise.race([Promise.allSettled([...pending]), new Promise<void>((resolve) => setTimeout(resolve, 3_000))])
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Shared send gate: pre-session events and the perf lane send only when an `Authorization` header is set. */
export function hasTelemetryAuth(config: TelemetryConfig): boolean {
	return Object.keys(config.headers).some((k) => k.toLowerCase() === "authorization")
}

/**
 * Send a pre-session telemetry event through the standard OTEL transport.
 *
 * The returned promise resolves when the HTTP request completes (or fails).
 * Errors are never thrown. The promise is tracked internally so `drain()`
 * can await it before process exit.
 */
export function sendPreSessionEvent(
	config: TelemetryConfig,
	event: string,
	properties?: Record<string, string | number | boolean>,
): void {
	if (!config.enabled || !hasTelemetryAuth(config)) return

	const p = doSend(config, event, captureTelemetryPolicyGate(), properties)
	track(p)
}

async function doSend(
	config: TelemetryConfig,
	event: string,
	canSend: () => boolean,
	properties?: Record<string, string | number | boolean>,
): Promise<void> {
	try {
		if (!canSend()) return
		const apiKey = identityCredential(config)
		if (apiKey !== undefined) await ensureUserIdentity(apiKey)
		if (!canSend()) return

		const deviceId = ensureDeviceId()
		const attrs: Record<string, string | number | boolean> = {
			"telemetry.cli_version": getDetectedVersion(),
			...getOsMetadata(),
		}

		const identityMatches = apiKey !== undefined && identityKey === apiKey
		if (identityMatches && cachedUserId) attrs["user.account_uuid"] = cachedUserId

		if (properties) {
			for (const [key, value] of Object.entries(properties)) {
				attrs[`event.${key}`] = value
			}
		}

		const userEmail = identityMatches ? cachedUserEmail : undefined
		await sendLog(config, deviceId || "unknown", event, attrs, userEmail, canSend)
	} catch {
		// Swallow all errors — telemetry must never affect CLI operation.
	}
}
