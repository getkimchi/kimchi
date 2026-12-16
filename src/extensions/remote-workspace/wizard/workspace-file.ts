import { resolveWorkspaceSpec, WorkspaceSpecError } from "../../../sandbox/cloud/spec.js"
import { loadWorkspaceFile, WorkspaceFileError } from "../../../sandbox/cloud/workspace-file.js"
import type { WorkspaceFileState } from "./state.js"

/**
 * Reads `kimchi_workspace.yaml` for the Default row, as /remote-run does.
 * A broken file is a state, not a throw: it blocks only Default, and templates never use the file.
 */
export function readWorkspaceFile(cwd: string): WorkspaceFileState {
	try {
		const spec = resolveWorkspaceSpec(loadWorkspaceFile(cwd))
		return spec ? { status: "found", spec } : { status: "none" }
	} catch (err) {
		if (err instanceof WorkspaceFileError || err instanceof WorkspaceSpecError) {
			return { status: "invalid", message: err.message }
		}
		throw err
	}
}
