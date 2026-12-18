import type { ExtensionContext } from "@earendil-works/pi-coding-agent"
import type { HeaderPromo } from "../../components/logo.js"
import { isWindows } from "../../utils/os-metadata.js"
import { isInSandboxCluster } from "../../utils/sandbox.js"

/**
 * Right column of the startup header. Undefined where /remote-workspaces does
 * not exist (Windows), so the header keeps its default tips there.
 */
export function getHeaderPromo(accent: (s: string) => string): HeaderPromo | undefined {
	if (isInSandboxCluster()) {
		return {
			lines: ["You're in a remote workspace. The agent keeps working even if you close your laptop."],
			secondary: "If you're missing any dependencies, ask Kimchi to install them.",
		}
	}
	if (isWindows()) return undefined
	return {
		label: "Remote workspaces:",
		lines: [
			`Use ${accent("/remote-workspaces")} and run Kimchi in an isolated and secure virtual machine. The agent keeps working even if you close your laptop.`,
		],
	}
}

// ACP clients keep these two texts: the command is TUI only, and a client that
// opted into nothing must see no change.
export const DANGER_YOLO_WARNING =
	"WARNING: ALL permission checks disabled, including your deny rules. Use only in throwaway/sandbox environments."
export const CLASSIC_YOLO_WARNING =
	"WARNING: prompts and classifier disabled in yolo mode. Your deny rules still apply. For sandbox use only."

// Short TUI texts, so they fit next to other status items in small terminals.
export const YOLO_WARNING = "Warning: In YOLO Kimchi never asks for permissions."
export const NO_DENY_RULES_WARNING = "Warning: Kimchi never asks for permissions and ignores your deny rules."
const REMOTE_WORKSPACE_HINT = " Use in /remote-workspaces"

/**
 * Status-line text for a user-chosen yolo mode. Inside a workspace the bypass
 * is expected and the danger flag is always on, so one plain text fits both.
 * On a local machine it points to /remote-workspaces, which Windows does not have.
 */
export function getYoloWarning(dangerBypass: boolean, mode: ExtensionContext["mode"]): string {
	if (mode !== "tui") return dangerBypass ? DANGER_YOLO_WARNING : CLASSIC_YOLO_WARNING
	if (isInSandboxCluster()) return YOLO_WARNING
	// The danger flag also turns off deny rules, so the text must say so.
	const text = dangerBypass ? NO_DENY_RULES_WARNING : YOLO_WARNING
	return isWindows() ? text : `${text}${REMOTE_WORKSPACE_HINT}`
}
