import { expect, it } from "vitest"
import { formatRelativeTime } from "./relative-time.js"

it("uses the same short times for recent, older and unrecorded events", () => {
	const now = new Date("2031-02-02T10:00:00Z")
	for (const [stamp, words] of [
		["invalid", "—"],
		["2031-02-02T10:01:00Z", "just now"],
		["2031-02-02T09:57:00Z", "3m ago"],
		["2031-02-02T08:00:00Z", "2h ago"],
		["2031-02-01T10:00:00Z", "yesterday"],
		["2031-01-30T10:00:00Z", "3d ago"],
	])
		expect(formatRelativeTime(new Date(stamp), now)).toBe(words)
})
