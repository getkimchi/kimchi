import { describe, expect, it } from "vitest"
import type { InitialPermissionModeResolution } from "../permissions/mode-controller.js"
import type { PermissionMode, PermissionModeSource, PermissionModeState } from "../permissions/types.js"
import { createReviewPermissionModeRequest, selectExecutingReviewPermissionMode } from "./permission-mode.js"

function current(mode: PermissionMode, source: PermissionModeSource = "config"): PermissionModeState {
	return { mode, source, initiatedBy: "user" }
}

function initial(
	mode: PermissionMode,
	explicit: boolean,
	requested: PermissionMode = mode,
	source: PermissionModeSource = "config",
): InitialPermissionModeResolution {
	return { state: current(mode, source), requested, explicit, foreignYoloDowngraded: false }
}

describe("review permission-mode selection", () => {
	it.each([
		{ mode: "default", source: "flag" },
		{ mode: "auto", source: "env" },
		{ mode: "yolo", source: "runtime" },
	] as const)("inherits an explicitly requested $mode mode from $source", ({ mode, source }) => {
		const request = createReviewPermissionModeRequest(current(mode, source), initial(mode, true, mode, source))

		expect(request.explicit).toBe(true)
		expect(selectExecutingReviewPermissionMode(request, new Set(["plan", mode]))).toEqual({
			kind: "inherit",
			explicit: true,
		})
	})

	it("treats an explicitly configured default as explicit", () => {
		const request = createReviewPermissionModeRequest(current("auto"), initial("auto", true))

		expect(request.explicit).toBe(true)
		expect(selectExecutingReviewPermissionMode(request, new Set<PermissionMode>(["auto"]))).toMatchObject({
			kind: "inherit",
		})
	})

	it("prefers auto when no mode was requested", () => {
		const request = createReviewPermissionModeRequest(current("default"), initial("default", false))

		expect(selectExecutingReviewPermissionMode(request, new Set(["plan", "default", "auto", "yolo"]))).toEqual({
			kind: "override",
			explicit: false,
			mode: "auto",
			notice: 'Review runs in "auto" mode (no mode was set; execution was granted for this change).',
		})
	})

	it("falls back to default when auto is not allowed", () => {
		const request = createReviewPermissionModeRequest(current("plan"), initial("yolo", false, "yolo", "flag"))

		expect(request.explicit).toBe(false)
		expect(selectExecutingReviewPermissionMode(request, new Set(["plan", "default"]))).toMatchObject({
			kind: "override",
			mode: "default",
		})
	})

	it.each([
		{ requested: "yolo", effective: "auto", allowed: ["auto", "plan"], selected: "auto" },
		{ requested: "auto", effective: "default", allowed: ["default", "plan"], selected: "default" },
	] as const)("reselects after a policy downgrade from $requested to $effective", (entry) => {
		const request = createReviewPermissionModeRequest(
			current(entry.effective, "flag"),
			initial(entry.effective, false, entry.requested, "flag"),
		)

		expect(request.explicit).toBe(false)
		expect(selectExecutingReviewPermissionMode(request, new Set(entry.allowed))).toMatchObject({
			kind: "override",
			mode: entry.selected,
		})
	})

	it.each([
		new Set<PermissionMode>(["yolo"]),
		new Set<PermissionMode>(["plan", "yolo"]),
	])("fails instead of implicitly selecting yolo from %s", (allowed) => {
		const request = createReviewPermissionModeRequest(current("default"), initial("default", false))

		expect(selectExecutingReviewPermissionMode(request, allowed)).toMatchObject({
			kind: "error",
			message: expect.stringContaining("Pass --yolo explicitly"),
		})
	})

	it.each([
		new Set<PermissionMode>(["plan"]),
		new Set<PermissionMode>(),
	])("selects a static review when no executing mode is allowed: %s", (allowed) => {
		const request = createReviewPermissionModeRequest(current("default"), initial("default", false))

		expect(selectExecutingReviewPermissionMode(request, allowed)).toEqual({
			kind: "static",
			explicit: false,
			basis: "no-executing-mode",
		})
	})

	it("recognizes explicit plan and does not recognize a policy-clamped plan as explicit", () => {
		expect(
			createReviewPermissionModeRequest(current("plan", "flag"), initial("plan", true, "plan", "flag")).explicit,
		).toBe(true)
		expect(
			createReviewPermissionModeRequest(current("plan", "flag"), initial("plan", false, "auto", "flag")).explicit,
		).toBe(false)
	})
})
