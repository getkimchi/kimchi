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
	LOCAL_YOLO_WARNING,
	SANDBOX_YOLO_WARNING,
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
	it("promotes /remote-workspace on a local machine, with only the command accented", () => {
		setEnv("local")
		expect(getHeaderPromo(accent)).toEqual({
			label: "Remote workspaces:",
			lines: [
				"Use </remote-workspace> and run Kimchi in an isolated and secure virtual machine. The agent keeps working even if you close your laptop.",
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
	it("reassures inside a workspace, even with the danger flag", () => {
		setEnv("sandbox")
		expect(getYoloWarning(true, "tui")).toBe(SANDBOX_YOLO_WARNING)
		expect(getYoloWarning(false, "tui")).toBe(SANDBOX_YOLO_WARNING)
		expect(SANDBOX_YOLO_WARNING).toBe(
			"All permission checks disabled, good thing you're in an isolated remote workspace.",
		)
	})

	it("keeps the full-bypass warning for the danger flag on a local machine", () => {
		setEnv("local")
		expect(getYoloWarning(true, "tui")).toBe(DANGER_YOLO_WARNING)
		expect(DANGER_YOLO_WARNING).toContain("including your deny rules")
	})

	it("keeps the old yolo warning on Windows, without a command it cannot run", () => {
		setEnv("windows")
		expect(getYoloWarning(false, "tui")).toBe(CLASSIC_YOLO_WARNING)
		expect(CLASSIC_YOLO_WARNING).not.toContain("/remote-workspace")
	})

	it("points a local yolo user to /remote-workspace", () => {
		setEnv("local")
		expect(getYoloWarning(false, "tui")).toBe(
			"WARNING: prompts and classifier disabled in yolo mode. Deny rules still apply. Type /remote-workspace for sandbox use.",
		)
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
	})

	it("keeps every yolo string within the 122 columns the update notice leaves free", () => {
		for (const text of [LOCAL_YOLO_WARNING, CLASSIC_YOLO_WARNING, SANDBOX_YOLO_WARNING, DANGER_YOLO_WARNING]) {
			expect(text.length).toBeLessThanOrEqual(122)
		}
	})
})
