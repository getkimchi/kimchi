import { isInSandboxCluster } from "../../utils/sandbox.js"
import { readRemoteWorkspacePresentation } from "../remote-workspace-prototype-context.js"

export const REMOTE_WORKSPACE_YOLO_WARNING =
	"All permission checks disabled, good thing you're in an isolated remote workspace"
export const LOCAL_YOLO_WARNING =
	"WARNING: all permission checks disabled. Run the agent in an isolated remote workspace, not on your laptop."

/** Real sandbox worker detection, with an explicit metadata seam for the UX prototype. */
export function isRemoteWorkspaceRuntime(): boolean {
	return isInSandboxCluster() || readRemoteWorkspacePresentation() !== undefined
}

export function getYoloWorkspaceWarning(): string {
	return isRemoteWorkspaceRuntime() ? REMOTE_WORKSPACE_YOLO_WARNING : LOCAL_YOLO_WARNING
}
