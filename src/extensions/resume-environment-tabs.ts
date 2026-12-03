import { matchesKey } from "@earendil-works/pi-tui"
import { existingWorkspaces } from "../commands/start-remote-workspace.js"
import { type MockRemoteSession, remoteSessionsFor } from "./remote-workspace-prototype-sessions.js"

/** The two tabs of /resume. */
export type EnvironmentTab = "local" | "remote"

export const TAB_LABELS: Record<EnvironmentTab, string> = { local: "Local", remote: "Remote" }

/**
 * State of the Local/Remote tabs in /resume. Plain data and key handling, with no rendering, so the
 * upstream selector wrapper stays thin and this can be tested without it.
 */
export class EnvironmentTabs {
	tab: EnvironmentTab = "local"
	selected = 0

	/** Remote sessions of the workspaces this account has; none for a user with no workspace. */
	get remoteSessions(): MockRemoteSession[] {
		return remoteSessionsFor(existingWorkspaces().map((workspace) => workspace.workspaceName))
	}

	switchTo(tab: EnvironmentTab): boolean {
		if (this.tab === tab) return false
		this.tab = tab
		this.selected = 0
		return true
	}

	/**
	 * Left goes to Local, right to Remote, and a press toward the edge does nothing, like tabs elsewhere in
	 * the prototype (the session browser). `canSwitch` is false while the search box has text, so the arrows
	 * keep moving the cursor in the query instead of changing tab. Returns true when the key was used.
	 */
	handleSwitchKey(data: string, canSwitch: boolean): boolean {
		if (!canSwitch) return false
		if (matchesKey(data, "left")) {
			this.switchTo("local")
			return true
		}
		if (matchesKey(data, "right")) {
			this.switchTo("remote")
			return true
		}
		return false
	}

	/** Up/down inside the Remote tab. Returns true when the key was used. */
	handleRemoteNavigation(data: string): boolean {
		const count = this.remoteSessions.length
		if (matchesKey(data, "up") || data === "k") {
			this.selected = Math.max(0, this.selected - 1)
			return true
		}
		if (matchesKey(data, "down") || data === "j") {
			this.selected = Math.min(Math.max(0, count - 1), this.selected + 1)
			return true
		}
		return false
	}

	selectedRemoteSession(): MockRemoteSession | undefined {
		return this.remoteSessions[this.selected]
	}
}
