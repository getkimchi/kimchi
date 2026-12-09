import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
	clearRemoteWorkspacePresentation,
	setRemoteWorkspacePresentation,
} from "../remote-workspace-prototype-context.js"
import { getYoloWorkspaceWarning, LOCAL_YOLO_WARNING, REMOTE_WORKSPACE_YOLO_WARNING } from "./workspace-warning.js"

describe("workspace-aware yolo warning", () => {
	beforeEach(() => {
		clearRemoteWorkspacePresentation()
		vi.unstubAllEnvs()
	})
	afterEach(() => {
		clearRemoteWorkspacePresentation()
		vi.unstubAllEnvs()
	})

	it("keeps the local warning away from remote workspaces", () => {
		expect(getYoloWorkspaceWarning()).toBe(LOCAL_YOLO_WARNING)
	})

	it("the local warning points to /remote-workspaces for sandbox use", () => {
		expect(LOCAL_YOLO_WARNING).toBe(
			"WARNING: prompts and classifier disabled in yolo mode. Your deny rules still apply. Type /remote-workspaces for sandbox use.",
		)
		expect(LOCAL_YOLO_WARNING).toContain("/remote-workspaces")
		expect(LOCAL_YOLO_WARNING).not.toContain("ctrl+e")
		expect(LOCAL_YOLO_WARNING).not.toContain("laptop")
	})

	it("is a single short line: nothing to dismiss or answer, so cycling through yolo costs nothing", () => {
		expect(LOCAL_YOLO_WARNING).not.toContain("\n")
		expect(LOCAL_YOLO_WARNING.length).toBeLessThan(130)
	})

	it("claims an isolated workspace when the orchestrator marks the runtime as a sandbox", () => {
		vi.stubEnv("KIMCHI_SANDBOX", "true")
		expect(getYoloWorkspaceWarning()).toBe(REMOTE_WORKSPACE_YOLO_WARNING)
		expect(getYoloWorkspaceWarning()).toBe(
			"All permission checks disabled, good thing you're in an isolated remote workspace",
		)
	})

	it("recognizes the selected workspace in a prototype run", () => {
		setRemoteWorkspacePresentation({ workspaceName: "billing-webhooks", templateName: "team-backend" })
		expect(getYoloWorkspaceWarning()).toBe(REMOTE_WORKSPACE_YOLO_WARNING)
	})
})
