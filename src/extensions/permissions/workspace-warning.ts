import { isInSandboxCluster } from "../../utils/sandbox.js"
import { readRemoteWorkspacePresentation } from "../remote-workspace-prototype-context.js"

export const REMOTE_WORKSPACE_YOLO_WARNING =
	"All permission checks disabled, good thing you're in an isolated remote workspace"
/**
 * Shown in the status line while YOLO is active on this computer. Passive on purpose: shift+tab passes through
 * YOLO on its way around the modes, so nothing here may interrupt or ask. It only names the way out.
 */
export const LOCAL_YOLO_WARNING =
	"WARNING: prompts and classifier disabled in yolo mode. Your deny rules still apply. Type /remote-workspaces for sandbox use."

/** Real sandbox worker detection, with an explicit metadata seam for the UX prototype. */
export function isRemoteWorkspaceRuntime(): boolean {
	return isInSandboxCluster() || readRemoteWorkspacePresentation() !== undefined
}

export function getYoloWorkspaceWarning(): string {
	return isRemoteWorkspaceRuntime() ? REMOTE_WORKSPACE_YOLO_WARNING : LOCAL_YOLO_WARNING
}
