import { initTheme } from "@earendil-works/pi-coding-agent"
import { beforeAll, expect, it, vi } from "vitest"
import { menuItems, savedChange, settingsMenu } from "./menu.js"

beforeAll(() => {
	initTheme("default")
})

const saved = { enabled: true, limit: 8, settings: { questions: "agent", approvals: "me", wait: "2" } } as const

it("shows every setting in plain words with its saved value", () => {
	expect(menuItems(saved).map(({ label, currentValue, values }) => ({ label, currentValue, values }))).toEqual([
		{ label: "Messages between sessions", currentValue: "On", values: ["On", "Off"] },
		{
			label: "Questions from requests",
			currentValue: "Agent decides",
			values: ["Agent decides", "Session that asked", "Me here"],
		},
		{ label: "Tool approvals", currentValue: "Me", values: ["Me", "Session that asked", "Agent decides"] },
		{ label: "Wait before asking here", currentValue: "2 min", values: ["1 min", "2 min", "5 min", "Never"] },
		{ label: "Messages in a row", currentValue: "8", values: ["4", "8", "16", "32"] },
	])
	// A limit set with /session-messages limit stays on offer among the presets.
	expect(menuItems({ ...saved, limit: 20 })[4].values).toEqual(["4", "8", "16", "20", "32"])
})

it("saves each row's new value under its own setting", () => {
	expect(savedChange("enabled", "Off")).toEqual({ enabled: false })
	expect(savedChange("questions", "Session that asked")).toEqual({ questions: "requester" })
	expect(savedChange("approvals", "Agent decides")).toEqual({ approvals: "agent" })
	expect(savedChange("wait", "Never")).toEqual({ wait: "never" })
	expect(savedChange("limit", "16")).toEqual({ limit: 16 })
})

it("saves a change as soon as it is made, and closes on Esc", () => {
	const save = vi.fn()
	const done = vi.fn()
	const menu = settingsMenu(saved, save, done)
	menu.handleInput("\x1b[B")
	menu.handleInput("\r")
	expect(save).toHaveBeenCalledWith({ questions: "requester" })
	menu.handleInput("\x1b")
	expect(done).toHaveBeenCalled()
})
