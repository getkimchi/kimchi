import { getCapabilities, setCapabilities, type TerminalCapabilities } from "@earendil-works/pi-tui"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { renderBorderedImagePreview } from "./user-image-preview-row.js"

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC"

describe("bordered user image preview", () => {
	let capabilities: TerminalCapabilities

	beforeEach(() => {
		capabilities = { ...getCapabilities() }
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false })
	})

	afterEach(() => setCapabilities(capabilities))

	it("places preview pixels below jump-to-latest text and its non-default background", () => {
		const lines = renderBorderedImagePreview(
			{ type: "image", mimeType: "image/png", data: PNG },
			20,
			22,
			(text) => text,
		)
		const imageLine = lines.find((line) => line.includes("\x1b_G"))

		expect(imageLine).toContain("\x1b_Gz=-1073741825,a=T")
		expect(imageLine).toContain(`;${PNG}\x1b\\`)
		expect(lines[0]).toContain("┌")
		expect(lines.at(-1)).toContain("└")
	})
})
