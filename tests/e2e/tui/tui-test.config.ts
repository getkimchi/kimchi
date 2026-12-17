import { defineConfig } from "@microsoft/tui-test"

export default defineConfig({
	// Retry transient startup/render races (TUI e2e is timing-sensitive).
	retries: 2,
	// Multi-turn scenarios can include follow-up prompts and compaction, so they
	// need more than the default 30s.
	timeout: 60_000,
})
