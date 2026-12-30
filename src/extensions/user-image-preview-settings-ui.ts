import { SettingsSelectorComponent } from "@earendil-works/pi-coding-agent"
import { type Component, Container } from "@earendil-works/pi-tui"
import { notifyUserImagePreviewWarning } from "./user-image-preview-notifier.js"
import {
	isUserImagePreviewMode,
	readUserImagePreviewMode,
	USER_IMAGE_PREVIEW_MODES,
	writeUserImagePreviewMode,
} from "./user-image-preview-settings.js"

const SETTINGS_ENTRY_PATCH_FLAG = Symbol.for("pi-claude-style-tools:patched-user-image-settings")
const ITEM_ID = "user-image-previews"
const DESCRIPTION =
	"Sent images: 'always' shows small previews immediately, while 'on-click' reveals them with a marker click. Draft previews follow the cursor in either mode; 'show images' disables all previews."

interface SettingsListItem {
	id: string
	label: string
	description: string
	currentValue: string
	values: string[]
}

/** Add the preview-mode row to a real or duck-typed SettingsList. */
export function maybeInjectUserImagePreviewSetting(list: unknown): boolean {
	if (!list || typeof list !== "object") return false
	const candidate = list as { items?: SettingsListItem[]; onChange?: (id: string, newValue: string) => void }
	if (!Array.isArray(candidate.items) || typeof candidate.onChange !== "function") return false
	const items = candidate.items
	if (items.some((item) => item.id === ITEM_ID)) return false

	items.push({
		id: ITEM_ID,
		label: "User image previews",
		description: DESCRIPTION,
		currentValue: readUserImagePreviewMode(),
		values: [...USER_IMAGE_PREVIEW_MODES],
	})
	const originalOnChange = candidate.onChange
	candidate.onChange = (id, newValue) => {
		if (id !== ITEM_ID) {
			originalOnChange(id, newValue)
			return
		}
		if (!isUserImagePreviewMode(newValue)) return
		const result = writeUserImagePreviewMode(newValue)
		const item = items.find((entry) => entry.id === ITEM_ID)
		if (!result.ok) {
			if (item) item.currentValue = readUserImagePreviewMode()
			notifyUserImagePreviewWarning(`Could not save preview mode: ${result.error}`)
			return
		}
		if (item) item.currentValue = newValue
	}
	return true
}

export function patchUserImagePreviewSettingsEntry(): void {
	const proto = Container.prototype as Container & Record<PropertyKey, unknown>
	if (proto[SETTINGS_ENTRY_PATCH_FLAG]) return
	const original = proto.addChild
	if (typeof original !== "function") return
	proto.addChild = function patchedUserImagePreviewAddChild(child: Component) {
		const result = original.call(this, child)
		try {
			if (this instanceof SettingsSelectorComponent) maybeInjectUserImagePreviewSetting(child)
		} catch {
			// A Kimchi preference must never break upstream settings rendering.
		}
		return result
	}
	proto[SETTINGS_ENTRY_PATCH_FLAG] = true
}
