import { isNativeModifierPressed } from "@earendil-works/pi-tui/dist/native-modifiers.js"
import { openUrlInBrowser } from "./open-url-in-browser.js"

export function shouldOpenImageInDefaultViewer(ctrlPressed: boolean): boolean {
	return ctrlPressed || isNativeModifierPressed("command")
}

export function imageOpenUnavailableMessage(id: number): string {
	return `[Image #${id}] is not available to open`
}

export function imageOpenFailureMessage(id: number, error: unknown): string {
	const detail = error instanceof Error ? error.message : String(error)
	return `Could not open [Image #${id}] in the default viewer: ${detail}`
}

export async function openImageInDefaultViewer(path: string): Promise<void> {
	await openUrlInBrowser(path)
}
