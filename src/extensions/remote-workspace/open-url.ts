import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent"
import { openUrlInBrowser } from "../../utils/open-url-in-browser.js"
import { readE2eSeam } from "../e2e-seam.js"

export interface OpenUrlOptions {
	/** What the link opens, for the notice: "Opening ${what} in your browser". */
	what: string
	/** A line shown under the link: what to do next. */
	next?: string
	/** Test seam for the browser opener. */
	_open?: (url: string) => Promise<unknown>
}

/**
 * Show the URL as text first, so the user can still open it when no browser
 * starts (SSH session, headless box), then try to open it. Everything goes in
 * one notice: the TUI shows only the latest one, so a second notice would hide
 * the link.
 */
export async function openUrlWithFallback(
	ui: Pick<ExtensionUIContext, "notify">,
	url: string,
	options: OpenUrlOptions,
): Promise<void> {
	const message = (main: string) => [main, options.next].filter(Boolean).join("\n")
	ui.notify(message(`Opening ${options.what} in your browser: ${url}`), "info")
	if (readE2eSeam("KIMCHI_E2E_FAKE_BROWSER_OPEN") === "1") return
	const opener = options._open ?? ((target: string): Promise<unknown> => openUrlInBrowser(target))
	try {
		await opener(url)
	} catch {
		ui.notify(message(`Could not open your browser. Open this link yourself: ${url}`), "warning")
	}
}
