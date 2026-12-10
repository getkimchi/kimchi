const DIRECT_TOOLS_REFRESH_NOTICE = /^MCP: direct tools refreshed \(\+\d+, ~\d+, -\d+\)$/

export function shouldSuppressMcpNotification(message: string): boolean {
	return DIRECT_TOOLS_REFRESH_NOTICE.test(message)
}
