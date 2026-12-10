import { isWindows } from "../../utils/os-metadata.js"
import { isInSandboxCluster } from "../../utils/sandbox.js"

/** Same rule as the teleport commands: they reach a workspace from a local, non-Windows machine. */
export function isRemoteWorkspaceAvailable(): boolean {
	return !isInSandboxCluster() && !isWindows()
}
