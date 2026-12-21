/**
 * Model-callable remote dispatch, gated by `isRemoteRunEnabled()` and
 * suppressed in `--print` runs where no human can answer the consent dialog.
 * The TUI-E2E seam below exercises the remote completion flow.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { readE2eSeam } from "../e2e-seam.js"
import { shouldSuppressInteractiveTools } from "../print-mode.js"
import { registerDispatchToCloudAgentTool } from "./dispatch-tool.js"
import { handleRemoteCompletion } from "./post-completion.js"
import { isRemoteRunEnabled } from "./runner.js"

/**
 * TUI-E2E seam (KIMCHI_E2E_FAKE_REMOTE_COMPLETION=1): fires a deterministic
 * PR-intent completion shortly after session start so the TUI E2E drives the
 * REAL completion machinery — diff stats, dropdown, consent gates, push
 * orchestration — without depending on session-resume discovery (unreliable
 * across hosts) or a fake remote worker (unimplementable in scope). Pairs
 * with KIMCHI_E2E_FAKE_SANDBOX_GIT for canned git responses. Test-only env
 * vars; never set in production.
 */
function maybeFireFakeCompletion(pi: ExtensionAPI): void {
	if (readE2eSeam("KIMCHI_E2E_FAKE_REMOTE_COMPLETION") !== "1") return
	pi.on("session_start", (_event, ctx) => {
		setTimeout(() => {
			if (!ctx.hasUI) return
			void handleRemoteCompletion(pi, ctx, "E2E fake remote result line one", "plan", {
				transcriptPath: undefined,
				agentId: "e2e-remote-agent",
				remoteSession: {
					workspaceId: "ws-e2e",
					sessionName: "acp-e2e",
					wsUrl: "ws://e2e.fake",
					host: "e2e.fake",
					cwd: "/home/sandbox/acp-e2e",
				},
				acpSessionId: "acp-e2e",
				gitWorkflow: {
					branch: "kimchi/e2e-fix-login",
					baseBranch: "main",
					baseSha: "a".repeat(40),
				},
			}).catch(() => {})
		}, 1_500)
	})
}

export default function remoteRunExtension(pi: ExtensionAPI): void {
	if (!isRemoteRunEnabled()) return

	// Headless --print runs have no human for the consent dialog, and
	// dispatch is a supervised, user-led convenience an unsupervised agent
	// should never trigger — the tool could only ever fail with no_ui, so
	// don't register it at all. The execute-time hasUI check inside the tool stays as
	// defense-in-depth for UI-less sessions under interactive launches
	// (e.g. subagent workers).
	if (!shouldSuppressInteractiveTools()) {
		registerDispatchToCloudAgentTool(pi)
	}

	maybeFireFakeCompletion(pi)
}
