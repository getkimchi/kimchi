import type { Theme } from "@earendil-works/pi-coding-agent"
import type { SelectListTheme } from "@earendil-works/pi-tui"

/** A SelectList theme built from the theme passed in. Upstream
 *  `getSelectListTheme()` reads the module-global theme, which is undefined
 *  for extensions loaded through jiti. */
export function selectListTheme(theme: Theme): SelectListTheme {
	return {
		selectedPrefix: (text) => theme.fg("accent", text),
		selectedText: (text) => theme.fg("accent", text),
		description: (text) => theme.fg("muted", text),
		scrollInfo: (text) => theme.fg("muted", text),
		noMatch: (text) => theme.fg("muted", text),
	}
}
