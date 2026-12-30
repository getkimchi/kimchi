let notifier: ((message: string) => void) | undefined

export function setUserImagePreviewNotifier(next: (message: string) => void): void {
	notifier = next
}

export function clearUserImagePreviewNotifier(): void {
	notifier = undefined
}

export function notifyUserImagePreviewWarning(message: string): void {
	notifier?.(message)
}
