import type { InlineExtension } from "@earendil-works/pi-coding-agent"
import { bashParserGateExtension } from "./extensions/bash-parser-gate.js"

export interface SessionLaunch {
	/** The list for main() or runAcpMode(): the bash parser gate, then Kimchi's extensions. */
	withBashParserGate(extensionFactories: readonly InlineExtension[]): InlineExtension[]
}

/**
 * Starts the parser load at the beginning of session startup, so it overlaps
 * the model fetch and the setup wizard, and does not wait for it. The gated
 * extension list is only available from the returned launch, so a session
 * cannot get it without starting the load first. The gate goes first, so its
 * before_agent_start and user_bash handlers make each run wait before any
 * other handler parses a command.
 */
export function startSessionLaunch(startBashParserInit: () => void): SessionLaunch {
	startBashParserInit()
	return {
		withBashParserGate: (extensionFactories) => [bashParserGateExtension, ...extensionFactories],
	}
}
