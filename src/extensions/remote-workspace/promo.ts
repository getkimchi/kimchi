import type { ExtensionContext } from "@earendil-works/pi-coding-agent"
import type { HeaderPromo } from "../../components/logo.js"
import { isWindows } from "../../utils/os-metadata.js"
import { isInSandboxCluster } from "../../utils/sandbox.js"

/**
 * Right column of the startup header. Undefined where /remote-workspace does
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
			`Use ${accent("/remote-workspace")} and run Kimchi in an isolated and secure virtual machine. The agent keeps working even if you close your laptop.`,
		],
	}
}

export const SANDBOX_YOLO_WARNING = "All permission checks disabled, good thing you're in an isolated remote workspace."
export const DANGER_YOLO_WARNING =
	"WARNING: ALL permission checks disabled, including your deny rules. Use only in throwaway/sandbox environments."
export const CLASSIC_YOLO_WARNING =
	"WARNING: prompts and classifier disabled in yolo mode. Your deny rules still apply. For sandbox use only."
export const LOCAL_YOLO_WARNING =
	"WARNING: prompts and classifier disabled in yolo mode. Deny rules still apply. Type /remote-workspace for sandbox use."

/**
 * Status-line text for a user-chosen yolo mode. Inside a workspace the bypass
 * is expected, so the text reassures instead of warning. On a local machine it
 * points to /remote-workspace, which Windows does not have.
 */
export function getYoloWarning(dangerBypass: boolean, mode: ExtensionContext["mode"]): string {
	// ACP (mode "rpc") also receives this status. Keep its text unchanged: the
	// command is TUI only, and a client that opted into nothing must see no change.
	if (mode !== "tui") return dangerBypass ? DANGER_YOLO_WARNING : CLASSIC_YOLO_WARNING
	if (isInSandboxCluster()) return SANDBOX_YOLO_WARNING
	if (dangerBypass) return DANGER_YOLO_WARNING
	if (isWindows()) return CLASSIC_YOLO_WARNING
	return LOCAL_YOLO_WARNING
}
