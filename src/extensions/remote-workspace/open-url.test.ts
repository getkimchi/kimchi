import { afterEach, describe, expect, it, vi } from "vitest"
import { createContext } from "../__mocks__/context.js"
import { openUrlWithFallback } from "./open-url.js"

const URL = "https://console.example.com/workspaces?org=o"

afterEach(() => {
	vi.unstubAllEnvs()
})

describe("openUrlWithFallback", () => {
	it("shows the URL as text, then opens it", async () => {
		vi.stubEnv("KIMCHI_E2E_FAKE_BROWSER_OPEN", "")
		const { ui } = createContext()
		const open = vi.fn(async () => undefined)
		await openUrlWithFallback(ui, URL, { what: "the Kimchi console", _open: open })
		expect(ui.notify).toHaveBeenCalledWith(`Opening the Kimchi console in your browser: ${URL}`, "info")
		expect(open).toHaveBeenCalledWith(URL)
	})

	it("only shows the URL under the e2e browser seam", async () => {
		vi.stubEnv("KIMCHI_E2E_FAKE_BROWSER_OPEN", "1")
		const { ui } = createContext()
		const open = vi.fn(async () => undefined)
		await openUrlWithFallback(ui, URL, { what: "the Kimchi console", _open: open })
		expect(ui.notify).toHaveBeenCalledWith(`Opening the Kimchi console in your browser: ${URL}`, "info")
		expect(open).not.toHaveBeenCalled()
	})

	it("puts the lead and next lines in the same notice as the link", async () => {
		vi.stubEnv("KIMCHI_E2E_FAKE_BROWSER_OPEN", "1")
		const { ui } = createContext()
		await openUrlWithFallback(ui, URL, { what: "the Kimchi console", lead: "First.", next: "Then this." })
		expect(ui.notify).toHaveBeenCalledTimes(1)
		expect(ui.notify).toHaveBeenCalledWith(
			`First.\nOpening the Kimchi console in your browser: ${URL}\nThen this.`,
			"info",
		)
	})

	it("keeps the next step in the warning when the browser cannot be opened", async () => {
		vi.stubEnv("KIMCHI_E2E_FAKE_BROWSER_OPEN", "")
		const { ui } = createContext()
		const open = vi.fn(async () => {
			throw new Error("no browser")
		})
		await openUrlWithFallback(ui, URL, { what: "the Kimchi console", next: "Then this.", _open: open })
		expect(ui.notify).toHaveBeenLastCalledWith(
			`Could not open your browser. Open this link yourself: ${URL}\nThen this.`,
			"warning",
		)
	})

	it("warns with the URL when the browser cannot be opened", async () => {
		vi.stubEnv("KIMCHI_E2E_FAKE_BROWSER_OPEN", "")
		const { ui } = createContext()
		const open = vi.fn(async () => {
			throw new Error("xdg-open missing")
		})
		await openUrlWithFallback(ui, URL, { what: "the Kimchi console", _open: open })
		expect(ui.notify).toHaveBeenLastCalledWith(
			`Could not open your browser. Open this link yourself: ${URL}`,
			"warning",
		)
	})
})
