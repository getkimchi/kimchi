import open from "open"

export interface OpenUrlInBrowserDeps {
	/** Test seam: replaces the `open` package. */
	launch?: (url: string) => unknown
}

/**
 * Open a URL in the user's browser. Every browser open in Kimchi goes through
 * here; nothing else imports the `open` package.
 *
 * Resolves once the browser launcher (`open` on macOS, `xdg-open` on Linux,
 * PowerShell on Windows) has started. Rejects when the launcher cannot be
 * started, for example on a headless Linux box with no `xdg-open`; callers
 * catch that and show the URL as text.
 *
 * A launcher failure must never become an uncaught `error` event: that kills
 * the whole process, in the middle of a login or a session. `open` 11 turns a
 * failed start into a rejection but drops its `error` listener once the
 * launcher has started, so the listener below covers anything the launcher
 * emits later.
 */
export async function openUrlInBrowser(url: string, deps: OpenUrlInBrowserDeps = {}): Promise<void> {
	const launch = deps.launch ?? open
	const launcher = await launch(url)
	if (emitsErrors(launcher)) launcher.on("error", () => {})
}

function emitsErrors(value: unknown): value is { on(event: "error", listener: (error: Error) => void): unknown } {
	return typeof value === "object" && value !== null && typeof (value as { on?: unknown }).on === "function"
}
