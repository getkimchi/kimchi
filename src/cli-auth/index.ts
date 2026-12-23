/**
 * CLI Browser Authentication Orchestration
 *
 * Starts a localhost callback server, opens the user's browser to the
 * Kimchi web app login page, and waits for the token to be delivered
 * back to the callback.
 */

import type { ChildProcess } from "node:child_process"
import { resolveEndpoints } from "../config.js"
import { readE2eSeam } from "../extensions/e2e-seam.js"
import { openUrlInBrowser } from "../utils/open-url-in-browser.js"
import { generateState, startCallbackServer } from "./callback-server.js"

/** Thrown by authenticateViaBrowser when `onOpenFailure` is "fail" and no browser could be opened. */
export class BrowserOpenError extends Error {
	constructor() {
		super("Browser login failed: could not open a browser")
		this.name = "BrowserOpenError"
	}
}

export interface BrowserAuthOptions {
	/** Base URL of the Kimchi web app (default: https://app.kimchi.dev) */
	webAppUrl?: string
	/** Override for testing: bypass browser open and print URL instead */
	quiet?: boolean
	/** Injected open function for testing */
	_open?: (url: string) => Promise<ChildProcess | undefined>
	/** What to do when the browser cannot be opened. "wait" (the default) logs
	 *  the link and keeps waiting for the callback, which suits a terminal where
	 *  the user can open the link. "fail" ends the flow with a BrowserOpenError,
	 *  for clients that have no place to show the link while they wait. */
	onOpenFailure?: "wait" | "fail"
	/** Optional callback to receive status messages instead of console.log */
	onMessage?: (message: string) => void
	/** Optional callback invoked with the browser URL before the browser opens */
	onBrowserUrl?: (url: string) => void
	/** Copy shown on the callback success page. Terminal logins keep the default
	 *  ("Your CLI is now connected…"); flows launched by other clients (ACP
	 *  authenticate(), e.g. Studio's in-app login) pass copy that doesn't
	 *  assume the terminal CLI. */
	successMessage?: string
	/** Abort the flow (e.g. user pressed Esc): tears down the callback server early. */
	signal?: AbortSignal
}

/**
 * Authenticate via browser.  The user is redirected to the Kimchi web
 * app, logs in if necessary, and the resulting API key is sent back to
 * a transient localhost callback server.
 *
 * @returns The raw API key token (e.g. "castai_v1_…")
 * @throws If the user cancels, the browser flow errors, or times out.
 */
export interface BrowserAuthResult {
	token: string
}

export async function authenticateViaBrowser(options: BrowserAuthOptions = {}): Promise<BrowserAuthResult> {
	// Default follows the configured region; KIMCHI_WEB_APP_URL keeps top precedence.
	const webAppUrl = options.webAppUrl ?? resolveEndpoints().webAppUrl
	const state = generateState()
	const log = options.onMessage ?? console.log

	const callbackServer = await startCallbackServer(state, { successMessage: options.successMessage })

	// Let callers cancel the wait (e.g. the login dialog's Esc) instead of leaving
	// the callback server running until its 5-minute timeout. close() resolves the
	// pending result with a "Login cancelled" error, which surfaces as a throw below.
	const onAbort = () => callbackServer.close()

	try {
		if (options.signal?.aborted) {
			callbackServer.close()
			throw new Error("Browser login failed: Login cancelled")
		}
		options.signal?.addEventListener("abort", onAbort, { once: true })

		const callbackUrl = encodeURIComponent(callbackServer.url)
		const browserUrl = `${webAppUrl}/cli-auth?callback=${callbackUrl}&state=${encodeURIComponent(state)}`

		log(`Kimchi login: ${browserUrl}`)
		options.onBrowserUrl?.(browserUrl)

		// E2E seam: the TUI e2e rigs drive the real login flow, which would
		// otherwise pop open the developer's actual browser on every login test
		// — skip the opener under the harness (the URL is still logged, matching
		// the quiet path, so tests can read it from the terminal).
		if (options.quiet || readE2eSeam("KIMCHI_E2E_FAKE_BROWSER_OPEN") === "1") {
			log("If the browser did not open automatically, visit the URL above.")
		} else {
			log("Opening your browser to complete login…")
			const opener = options._open ?? openUrlInBrowser
			try {
				await opener(browserUrl)
			} catch {
				if (options.onOpenFailure === "fail") throw new BrowserOpenError()
				log("Couldn't open your browser automatically. Please visit the URL above manually.")
			}
		}

		const result = await callbackServer.result

		if (result.error) {
			throw new Error(`Browser login failed: ${result.error}`)
		}

		if (!result.token) {
			throw new Error("Browser login completed but no token was received")
		}

		callbackServer.close()
		return { token: result.token }
	} catch (err) {
		// Ensure the callback server is torn down on any error path
		callbackServer.close()
		throw err
	} finally {
		options.signal?.removeEventListener("abort", onAbort)
	}
}
