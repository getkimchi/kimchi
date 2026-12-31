import { vi } from "vitest"

export interface PreviewThumbnailMock {
	jobs: Array<() => void | Promise<void>>
	create: ReturnType<typeof vi.fn>
}

let currentMock: PreviewThumbnailMock | undefined

export function mockPreviewThumbnail(): PreviewThumbnailMock {
	const jobs: PreviewThumbnailMock["jobs"] = []
	const create = vi.fn()
	currentMock = { jobs, create }
	return currentMock
}

export function resetPreviewThumbnailMock(mock: PreviewThumbnailMock): void {
	mock.jobs.length = 0
	mock.create.mockReset()
}

export async function finishNextThumbnail(mock = currentMock): Promise<void> {
	if (!mock) throw new Error("thumbnail mock not installed")
	const job = mock.jobs.shift()
	if (!job) throw new Error("thumbnail job missing")
	await job()
}
