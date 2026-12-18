const LOGGED_SUPPRESSED_MCP_NOTICES: readonly RegExp[] = [
	// Tools a third-party server describes with schemas we cannot use; the user cannot fix them.
	/^MCP: .+ - \d+ tools skipped/,
	// Advisory that points at an adapter setting Kimchi users do not edit.
	/^MCP: \d+ direct tools resolved\. /,
]

// Routine MCP lifecycle notices. None of them asks the user to do anything, and
// real problems are reported separately (per-server connection errors, skipped
// tools). The one informational notice kept at startup is
// "direct tools for X will be available after restart", which is actionable.
const SUPPRESSED_MCP_NOTICES: readonly RegExp[] = [
	/^MCP: direct tools refreshed \(\+\d+, ~\d+, -\d+\)$/,
	// "N servers connected" and the partial "k/N" form. Each failed server
	// already reports its own error, and the tool count sums every server's
	// cached tools, not only the connected ones.
	/^MCP: (?:\d+\/)?\d+ servers connected \(\d+ tools\)$/,
	// A state the user chose, shown again on every launch.
	/^MCP: All \d+ server\(s\) are disabled$/,
	// One-time notice that points at a `pi config` command Kimchi does not have.
	/^Turned off Pi's built-in MCP so it doesn't run next to pi-mcp-adapter\./,
	...LOGGED_SUPPRESSED_MCP_NOTICES,
]

export function shouldSuppressMcpNotification(message: string): boolean {
	return SUPPRESSED_MCP_NOTICES.some((pattern) => pattern.test(message))
}

export function shouldLogSuppressedMcpNotification(message: string): boolean {
	return LOGGED_SUPPRESSED_MCP_NOTICES.some((pattern) => pattern.test(message))
}
