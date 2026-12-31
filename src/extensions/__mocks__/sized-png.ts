/** A PNG fixture with the given pixel dimensions: only the IHDR size is
 * rewritten, so it serves as data whose dimensions can be parsed, never as
 * real pixels to decode. */
export function sizedPng(widthPx: number, heightPx: number): string {
	const data = Buffer.from(
		"iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC",
		"base64",
	)
	data.writeUInt32BE(widthPx, 16)
	data.writeUInt32BE(heightPx, 20)
	return data.toString("base64")
}
