import type { ExtensionContext } from "@earendil-works/pi-coding-agent"
import { setTipWidgetLocation } from "../tips/index.js"
import { withWorkingHidden } from "../ui.js"

/** Run a remote-run prompt with the working indicator and the tips line hidden,
 *  so neither renders under the dialog. Both are restored even when `fn` throws. */
export async function withPromptChromeHidden<T>(ctx: Pick<ExtensionContext, "ui">, fn: () => Promise<T>): Promise<T> {
	const restoreTips = setTipWidgetLocation("hidden")
	try {
		return await withWorkingHidden(ctx, fn)
	} finally {
		restoreTips()
	}
}
