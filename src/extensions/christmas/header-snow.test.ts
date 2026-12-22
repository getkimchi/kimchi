import { EventEmitter } from "node:events"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { LOGO_SNOW_INTERVAL_MS } from "../../components/logo.js"
import { startHeaderSnowAnimation } from "./header-snow.js"

type SnowTui = Parameters<typeof startHeaderSnowAnimation>[0]["tui"]
type StdinLike = NonNullable<Parameters<typeof startHeaderSnowAnimation>[0]["stdin"]>

function makeTui(mode: "regular" | "fullscreen" = "fullscreen") {
	const scroll = { viewportTop: 0, previousViewportTop: 0 }
	const requestRender = vi.fn()
	const tui = {
		mode,
		get viewportTop() {
			return scroll.viewportTop
		},
		get previousViewportTop() {
			return scroll.previousViewportTop
		},
		requestRender,
	} as unknown as SnowTui
	return { tui, requestRender, scroll }
}

function makeLogo(height = 8) {
	return { invalidate: vi.fn(), renderedHeight: vi.fn(() => height) }
}

function makeStdin() {
	const emitter = new EventEmitter()
	return { emitter, stdin: emitter as unknown as StdinLike }
}

beforeEach(() => {
	vi.useFakeTimers()
	process.env.KIMCHI_XMAS = "on"
})

afterEach(() => {
	vi.useRealTimers()
	delete process.env.KIMCHI_XMAS
})

describe("startHeaderSnowAnimation", () => {
	it("does nothing outside the season: no timer, no stdin listener", () => {
		process.env.KIMCHI_XMAS = "off"
		const { tui, requestRender } = makeTui()
		const logo = makeLogo()
		const { emitter, stdin } = makeStdin()
		startHeaderSnowAnimation({ logo, tui, stdin })

		vi.advanceTimersByTime(LOGO_SNOW_INTERVAL_MS * 5)
		expect(requestRender).not.toHaveBeenCalled()
		expect(logo.invalidate).not.toHaveBeenCalled()
		expect(emitter.listenerCount("data")).toBe(0)
	})

	it("repaints on the cadence while focused and on screen", () => {
		const { tui, requestRender } = makeTui()
		const logo = makeLogo()
		const snow = startHeaderSnowAnimation({ logo, tui, stdin: makeStdin().stdin })

		vi.advanceTimersByTime(LOGO_SNOW_INTERVAL_MS * 3)
		expect(requestRender).toHaveBeenCalledTimes(3)
		expect(logo.invalidate).toHaveBeenCalledTimes(3)

		snow.dispose()
	})

	it("pauses while unfocused and resumes on focus", () => {
		const { tui, requestRender } = makeTui()
		const { emitter, stdin } = makeStdin()
		const snow = startHeaderSnowAnimation({ logo: makeLogo(), tui, stdin })

		emitter.emit("data", "\x1b[O")
		vi.advanceTimersByTime(LOGO_SNOW_INTERVAL_MS * 5)
		expect(requestRender).not.toHaveBeenCalled()

		emitter.emit("data", "\x1b[I")
		vi.advanceTimersByTime(LOGO_SNOW_INTERVAL_MS * 2)
		expect(requestRender).toHaveBeenCalledTimes(2)

		snow.dispose()
	})

	it("pauses when the header scrolls out of view", () => {
		for (const [mode, field] of [
			["fullscreen", "viewportTop"],
			["regular", "previousViewportTop"],
		] as const) {
			const { tui, requestRender, scroll } = makeTui(mode)
			const snow = startHeaderSnowAnimation({ logo: makeLogo(), tui, stdin: makeStdin().stdin })

			vi.advanceTimersByTime(LOGO_SNOW_INTERVAL_MS)
			expect(requestRender).toHaveBeenCalledTimes(1)

			scroll[field] = 40
			vi.advanceTimersByTime(LOGO_SNOW_INTERVAL_MS * 5)
			expect(requestRender).toHaveBeenCalledTimes(1)

			scroll[field] = 0
			vi.advanceTimersByTime(LOGO_SNOW_INTERVAL_MS)
			expect(requestRender).toHaveBeenCalledTimes(2)

			snow.dispose()
		}
	})

	it("stops once the season has ended", () => {
		const { tui, requestRender } = makeTui()
		const snow = startHeaderSnowAnimation({ logo: makeLogo(), tui, stdin: makeStdin().stdin })

		vi.advanceTimersByTime(LOGO_SNOW_INTERVAL_MS)
		expect(requestRender).toHaveBeenCalledTimes(1)

		process.env.KIMCHI_XMAS = "off"
		vi.advanceTimersByTime(LOGO_SNOW_INTERVAL_MS * 5)
		// The tick that saw the season end repaints once, then the timer stops.
		expect(requestRender).toHaveBeenCalledTimes(2)

		snow.dispose()
	})

	it("dispose stops the timer and removes the stdin listener", () => {
		const { tui, requestRender } = makeTui()
		const { emitter, stdin } = makeStdin()
		const snow = startHeaderSnowAnimation({ logo: makeLogo(), tui, stdin })

		vi.advanceTimersByTime(LOGO_SNOW_INTERVAL_MS)
		snow.dispose()
		expect(emitter.listenerCount("data")).toBe(0)
		emitter.emit("data", "\x1b[I")
		vi.advanceTimersByTime(LOGO_SNOW_INTERVAL_MS * 5)
		expect(requestRender).toHaveBeenCalledTimes(1)
	})
})
