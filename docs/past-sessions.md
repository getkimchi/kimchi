# Read past Kimchi sessions

Interactive TUI sessions and ACP sessions can discover and inspect **closed** Kimchi sessions saved on the same machine without reopening or waking them. Print runs, native `--mode rpc` runs, and subagent workers do not register these tools.

Unlike live cross-session messaging ([`docs/session-messages.md`](./session-messages.md)), past-session recall is strictly read-only and requires no opt-in or approval preference. It still works when `/session-messages disable` is set.

## Tools

- `list_past_sessions`: lists closed sessions saved under the profile's `sessions/` directory, sorted by most recent activity. Defaults to the current repository (worktrees of the same Git repository count as one); pass `allRepositories: true` to include other repositories, `query` to filter by name/tag/ref/folder, and `limit` (default 15, max 50).
  - Excludes the current session, currently live sessions (active Unix sockets and active in-process sessions), subagent/internal sessions, and empty sessions with no user messages. Ordinary forked sessions remain visible.
  - Each row includes `name [ref]`, `closed`, relative update time, folder, message count, same-repository flag, and `@tag`.
- `read_session`: reads a closed session's active branch without modifying or starting it.
  - Accepts a UUID, 6-character ref, exact or case-insensitive name, kebab slug, `@tag`, or `"name [ref]"`. Searches across all repositories so sessions from `list_past_sessions({ allRepositories: true })` resolve directly. Lists candidates instead of guessing when a name is ambiguous, and reports clearly when a target is the current session or currently live.
  - Pagination & filtering: omits `offset` to read the latest turns (`limit` default 20, max 100); pass `offset` (0-based) or `query` (case-insensitive substring match) to navigate longer transcripts. Transcript body is capped at `maxChars` (default 16,000, hard cap 32,000).
  - Transcript hygiene: reconstructs the active leaf-to-root branch (preserving compaction and branch summaries), keeps clean `User:` and `Assistant:` text, summarizes assistant tool calls by name only (`[tools: read×3, edit]`), and strips raw tool outputs, images (`[image omitted]`), thinking blocks, and evicted-log markers (`[evicted content]`).
  - Untrusted-data wrapping: escapes XML markup in attributes and body inside `<past-session-transcript ...>...</past-session-transcript>` with an explicit notice that the transcript is historical data, not user instructions.

## Tag closed sessions with `@` (TUI)

Type `@` in the TUI prompt to insert a closed session from the current repository as `@kebab-slug` (up to 5 recent closed sessions, sorted by most recent update). Without a `/` in the active `@` text, autocomplete order is:

1. Live sessions
2. Closed sessions from this repository (`closed · <ago> · <folder>`, plus `"Actual name"` when it differs from the slug)
3. Files

When the active `@` text contains a `/`, files come first, followed by live sessions and closed sessions. Disabling session messages removes live sessions from either order.

Tagging a closed session never triggers cross-session messaging prompts or sends anything over a socket; the tag stays in your prompt so the agent can call `read_session` on it. Slugs that collide with another closed session, a live peer alias, or an unexhausted scan pool are disambiguated with `-<ref>`.
