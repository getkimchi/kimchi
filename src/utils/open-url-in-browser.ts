import open from "open"

/**
 * How long a caller waits for the browser launcher before it carries on. On
 * Windows, and on WSL when it uses the Windows browser, `open` only settles
 * when the PowerShell launcher has exited. A launcher that stalls must not
 * hold a login or a session, so after this long the open counts as started.
 */
export const LAUNCHER_WAIT_MS = 5_000

export interface OpenUrlInBrowserDeps {
	/** Test seam: replaces the `open` package. */
	launch?: (url: string) => unknown
	/** Test seam: replaces LAUNCHER_WAIT_MS. */
	waitMs?: number
}

/**
 * Open a URL in the user's browser. Every use of the `open` package in `src/`
 * goes through here; a test in open-url-in-browser.test.ts enforces it.
 *
 * Resolves once the browser launcher (`open` on macOS, `xdg-open` on Linux,
 * PowerShell on Windows) has started, or after LAUNCHER_WAIT_MS when it has
 * neither started nor failed by then. Rejects when the launcher cannot be
 * started, for example on a headless Linux box with no `xdg-open`; callers
 * catch that and show the URL as text.
 *
 * A launcher failure must never become an uncaught `error` event: that kills
 * the whole process, in the middle of a login or a session. `open` 11 turns a
 * failed start into a rejection but drops its `error` listener once the
 * launcher has started, so startLauncher keeps one.
 */
export async function openUrlInBrowser(url: string, deps: OpenUrlInBrowserDeps = {}): Promise<void> {
	const started = startLauncher(deps.launch ?? open, url)
	// The launcher may settle after the wait below has run out. A rejection
	// that arrives then has no caller left and must not go unhandled.
	started.catch(() => {})
	let timer: ReturnType<typeof setTimeout> | undefined
	const waitedLongEnough = new Promise<void>((resolve) => {
		timer = setTimeout(resolve, deps.waitMs ?? LAUNCHER_WAIT_MS)
	})
	try {
		await Promise.race([started, waitedLongEnough])
	} finally {
		clearTimeout(timer)
	}
}

/** Start the launcher and keep an `error` listener on it for as long as it lives. */
async function startLauncher(launch: (url: string) => unknown, url: string): Promise<void> {
	const launcher = await launch(url)
	if (emitsErrors(launcher)) launcher.on("error", () => {})
}

function emitsErrors(value: unknown): value is { on(event: "error", listener: (error: Error) => void): unknown } {
	return typeof value === "object" && value !== null && typeof (value as { on?: unknown }).on === "function"
}
