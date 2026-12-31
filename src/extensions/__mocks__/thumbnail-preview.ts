import { vi } from "vitest"
import type * as thumbnailModule from "../user-image-preview-thumbnail.js"

export interface PreviewThumbnailMock {
	jobs: Array<() => void | Promise<void>>
	create: ReturnType<typeof vi.fn>
	module: Pick<typeof thumbnailModule, "createPreviewThumbnail" | "queuePreviewThumbnail">
}

export function mockPreviewThumbnail(): PreviewThumbnailMock {
	const jobs: PreviewThumbnailMock["jobs"] = []
	const create = vi.fn()
	return {
		jobs,
		create,
		module: {
			createPreviewThumbnail: create,
			queuePreviewThumbnail: (job) => {
				jobs.push(job)
			},
		},
	}
}

export function resetPreviewThumbnailMock(mock: PreviewThumbnailMock): void {
	mock.jobs.length = 0
	mock.create.mockReset()
}

export async function finishNextThumbnail(mock: PreviewThumbnailMock): Promise<void> {
	const job = mock.jobs.pop()
	if (!job) throw new Error("thumbnail job missing")
	await job()
}

/** Finish every queued job, unlike finishNextThumbnail, which demands one. */
export async function finishThumbnails(mock: PreviewThumbnailMock): Promise<void> {
	while (mock.jobs.length > 0) {
		await mock.jobs.pop()?.()
	}
}
