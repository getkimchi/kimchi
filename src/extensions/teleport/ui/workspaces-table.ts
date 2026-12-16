import type { WorkspaceStatus } from "../../../sandbox/cloud/types.js"

export interface WorkspaceRow {
	id: string
	/** Safe to print. */
	name: string
	/** The name exactly as the server has it, for calls that send it back. Undefined when `name` is empty. */
	rawName?: string
	status: WorkspaceStatus
	createdAt?: Date
	lastActivityAt?: Date
	host?: string
	/**
	 * Number of running sessions; "?" when unknown (not listed, or the listing
	 * failed); "-" when the workspace has no tmux, so no session keeps running.
	 */
	sessionCount: number | "?" | "-"
	/**
	 * Disambiguated display name. Falls back to `name` when the name is unique;
	 * adds an `-<id-prefix>` suffix on collisions, matching the SSH alias logic.
	 */
	displayName?: string
	/** The `Host` alias /ssh-config writes for this workspace; undefined without a host. */
	sshAlias?: string
	/** Pod CPU request in millicores (1500 = 1.5 vCPU), when known. */
	cpuMillicores?: number
	/** Pod memory request in bytes, when known. */
	ramBytes?: number
	/** Persistent-volume claim size in bytes, when known. */
	pvcSizeBytes?: number
}
