import { afterEach, describe, expect, it, vi } from "vitest"

const { osTypeMock } = vi.hoisted(() => ({ osTypeMock: vi.fn() }))
vi.mock("node:os", async (importOriginal) => {
	const actual = await importOriginal<typeof NodeOs>()
	return { ...actual, default: { ...actual, type: osTypeMock } }
})

import type * as NodeOs from "node:os"
import {
	CLASSIC_YOLO_WARNING,
	DANGER_YOLO_WARNING,
	getHeaderPromo,
	getYoloWarning,
	NO_DENY_RULES_WARNING,
	YOLO_WARNING,
} from "./promo.js"

const accent = (s: string) => `<${s}>`

function setEnv(env: "local" | "sandbox" | "windows"): void {
	osTypeMock.mockReturnValue(env === "windows" ? "Windows_NT" : "Linux")
	vi.stubEnv("KIMCHI_SANDBOX", env === "sandbox" ? "1" : "")
}

afterEach(() => {
	vi.unstubAllEnvs()
})

describe("getHeaderPromo", () => {
	it("promotes /remote-workspaces on a local machine, with only the command accented", () => {
		setEnv("local")
		expect(getHeaderPromo(accent)).toEqual({
			label: "Remote workspaces:",
			lines: [
				"Use </remote-workspaces> and run Kimchi in an isolated and secure virtual machine. The agent keeps working even if you close your laptop.",
			],
		})
	})

	it("says the user is in a workspace when running inside one", () => {
		setEnv("sandbox")
		expect(getHeaderPromo(accent)).toEqual({
			lines: ["You're in a remote workspace. The agent keeps working even if you close your laptop."],
			secondary: "If you're missing any dependencies, ask Kimchi to install them.",
		})
	})

	it("keeps the default header on Windows, where the command does not exist", () => {
		setEnv("windows")
		expect(getHeaderPromo(accent)).toBeUndefined()
	})
})

describe("getYoloWarning", () => {
	it("uses the PM's short text inside a workspace, with or without the danger flag", () => {
		setEnv("sandbox")
		expect(getYoloWarning(true, "tui")).toBe("Warning: In YOLO Kimchi never asks for permissions.")
		expect(getYoloWarning(false, "tui")).toBe("Warning: In YOLO Kimchi never asks for permissions.")
	})

	it("points a local yolo user to /remote-workspaces", () => {
		setEnv("local")
		expect(getYoloWarning(false, "tui")).toBe(
			"Warning: In YOLO Kimchi never asks for permissions. Use in /remote-workspaces",
		)
	})

	it("says deny rules are off for the danger flag on a local machine, with the hint", () => {
		setEnv("local")
		expect(getYoloWarning(true, "tui")).toBe(
			"Warning: Kimchi never asks for permissions and ignores your deny rules. Use in /remote-workspaces",
		)
	})

	it("leaves the hint out on Windows, where the command does not exist", () => {
		setEnv("windows")
		expect(getYoloWarning(false, "tui")).toBe("Warning: In YOLO Kimchi never asks for permissions.")
		expect(getYoloWarning(true, "tui")).toBe("Warning: Kimchi never asks for permissions and ignores your deny rules.")
	})

	it.each([
		"local",
		"sandbox",
		"windows",
	] as const)("keeps the classic text outside the TUI (%s), so ACP sees no change", (env) => {
		setEnv(env)
		expect(getYoloWarning(false, "rpc")).toBe(CLASSIC_YOLO_WARNING)
		expect(getYoloWarning(true, "rpc")).toBe(DANGER_YOLO_WARNING)
		expect(CLASSIC_YOLO_WARNING).toBe(
			"WARNING: prompts and classifier disabled in yolo mode. Your deny rules still apply. For sandbox use only.",
		)
		expect(DANGER_YOLO_WARNING).toBe(
			"WARNING: ALL permission checks disabled, including your deny rules. Use only in throwaway/sandbox environments.",
		)
	})

	it("keeps every yolo string within the 122 columns the update notice leaves free", () => {
		const texts = (["local", "sandbox", "windows"] as const).flatMap((env) => {
			setEnv(env)
			return [getYoloWarning(false, "tui"), getYoloWarning(true, "tui")]
		})
		for (const text of [...texts, CLASSIC_YOLO_WARNING, DANGER_YOLO_WARNING, YOLO_WARNING, NO_DENY_RULES_WARNING]) {
			expect(text.length).toBeLessThanOrEqual(122)
		}
	})
})
