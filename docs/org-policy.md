# Organization policy in the harness

Kimchi resolves organization policy at process startup, after successful Kimchi sign-in, and when it detects a changed effective credential at the next TUI or ACP work boundary. It doesn't poll for policy changes. To pick up an admin change on an unchanged credential, sign in again or restart the harness process. Opening another chat in the same backend alone doesn't fetch policy. A new remote harness uses its own credentials and cache; attaching to a running remote session doesn't transfer or refresh the local policy.

## Credential and cache scope

The policy follows the same account as model discovery: an environment key takes precedence over a trusted launch project's key, then a saved global key, then the stored Kimchi gateway credential. A separate ACP chat's working directory doesn't change the backend's account. Third-party subscriptions alone don't have Kimchi policy.

- **SSO:** startup renews an expiring credential before fetching policy. The organization chosen at sign-in is used for both the request path and gateway routing header. If a stored SSO entry has no selected organization, sign in again and choose one; Kimchi doesn't guess a default.
- **API keys:** Kimchi verifies the key to determine its organization, then resolves policy for that organization.
- **Offline or denied lookup:** Kimchi uses the last successful policy only if the auth kind, bearer fingerprint, platform endpoint, and known organization match. Without a match, the harness doesn't impose stale directives. A verified revoked API key can't use its fallback; an SSO resolve `401` alone isn't proof that the OAuth grant was revoked.

`~/.config/kimchi/org-policy.json` is a single last-success cache, not a statement that today's process applied that file. Version 1 stores `credentialKind`, `keyFingerprint`, `endpoint`, `orgId`, `fetchedAt` (Unix milliseconds), and optional `policy`. Even a successful response with no directives writes this marker. Older unscoped files aren't used offline; the next successful lookup replaces them. The org policy cache never stores the bearer.

## Applying a change

Permission restrictions, resource locks, hooks, managed redaction, and telemetry admission use the current policy. The TUI reloads an affected idle runtime when it needs a different set of registered resources or reporting context, preserving the chat. On ACP, new and reopened sessions use the new options and resources; an already-open session that needs rebinding asks the client to close and reopen it. No new ACP messages are required. Local resource overrides and saved telemetry consent aren't overwritten.

`extensions.cost-per-pr` has a channel-specific meaning independent of Agent telemetry. Its `FORCE_ON` mandates detailed PR-cost reporting even when Agent telemetry is `FORCE_OFF`; `FORCE_OFF` disables that channel. The saved `prReporting` choice is not rewritten, and it takes effect again after the lock is relaxed. Agent telemetry `FORCE_OFF` alone is not a guarantee that PR/request metadata will stay local—policies that require that guarantee must disable Cost to PR attribution too.

Telemetry collected under a retired identity or reporting policy is discarded. A request already sent can finish with its original headers, but no queued work or retry is sent under the retired revision.

## Diagnosing a missing file

Use TUI `/status` to distinguish the login organization from the policy result and timestamp. The `Prompt storage` row reports the server-resolved toggle and its source (`organization default`, `team`, `user`, or `API key`); it never infers scope from the login kind. A failed lookup with a matching cache shows the last-known value with `cached`, its last-confirmed timestamp, and `current state unavailable`, rather than presenting it as a current verdict. Missing policy, failed lookup without a matching cache, a server without the storage-provenance fields, and logout show `unavailable`, not `disabled`. When a fetch succeeds but the cache write fails, the policy still applies for the process. `KIMCHI_DEBUG_AUTH=1` adds policy outcome diagnostics on stderr without logging credentials or response bodies. Share the org, result, stage/status and timestamp—not the token or `auth.json`.
