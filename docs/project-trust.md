# Project trust and the `.kimchi/` folder

> **What you'll notice after upgrading**: the first time you open a project
> that contains project-local settings or TypeScript activation markers, kimchi
> asks "Trust project folder?" once. This includes TypeScript and JavaScript
> projects with only a `package.json` or `tsconfig.json`. Choose **Trust** and
> the decision is remembered per folder. Projects without any trust-requiring
> resource are not prompted. To skip the prompt entirely, set
> `defaultProjectTrust: "always"` in your global settings, but understand
> that this opts every project, including cloned ones, into project-local
> config and workspace-provided TypeScript execution without asking.

Kimchi reads project-local configuration from the `.kimchi/` folder in the
working directory (and `.claude/` for Claude Code compatibility resources).
Those settings can start helper programs (bash hooks), relax the permission
layer, and choose which server and API key kimchi uses — so they are gated
behind the same project-trust check the CLI runs for pi's own settings:

- **Before trust**, every project-scope reader fails closed: the project config,
  permissions, hooks, skills, agent personas, agent memory, tags, plan
  objective files, and agent rules (`.agents/rules/`) are not read at all. A
  cloned repo cannot redirect your endpoint, ride your API key, inject
  prompts via skills, or run hooks.
- **After trust**, everything applies. Trust is remembered per folder in
  `~/.config/kimchi/harness/agent/trust.json` (pi's trust store), so you are
  asked once per project, with the same options pi offers (Trust, Trust parent
  folder, session-only, Do not trust).
- **Don't hand-edit `trust.json`.** The store canonicalizes keys on write
  (realpaths — `/var` vs `/private/var` on macOS) and the lookup normalizes
  query paths (trailing slashes are stripped), so a hand-written key with a
  trailing slash or a non-canonical path silently never matches — the entry
  is dead at every depth. Prefer the ACP
  `_kimchi.dev/set_path_trust` ext method (Studio / other clients) or the
  trust prompt itself; both write through the normalizing store API.

## What triggers the prompt

The "Trust project folder?" prompt appears when the working directory contains
any of:

| Folder | Trust-requiring entries |
| --- | --- |
| `.config/kimchi/harness/` | `settings.json`, `extensions/`, `skills/`, `prompts/`, `themes/`, `SYSTEM.md`, `APPEND_SYSTEM.md` (pi's own project scope) |
| `.kimchi/` | `config.json`, `permissions.json`, `permissions.local.json`, `hooks.json`, `hooks.local.json`, `hooks/`, `skills/`, `agents/`, `agents.json`, `agent-memory/`, `agent-memory-local/`, `mcp.json`, `tags.json`, `plans/`, `ferments/` |
| `.claude/` | `skills/`, `settings.json`, `settings.local.json` |
| `.pi/agent/skills` | kimchi's default skill discovery also reads this pi-style project location (gated on trust like the others) |
| any ancestor | `.agents/skills/`, `.agents/rules/`, plus the `.kimchi/`/`.claude/` entries above — detection walks cwd and its ancestors (the skills/tags/agent-rules readers walk ancestors, so detection must match), with the user's home directory excluded |
| TypeScript workspace | `package.json`, `tsconfig.json`, `node_modules/typescript`, `.vscode/pnpify/typescript`, `.yarn/sdks/typescript`, `.pnpm/sdks/typescript` |

The TypeScript markers trigger the existing trust prompt even when dependencies
are not installed yet. In addition to checking the cwd and relevant ancestors,
detection searches for nested `package.json` and `tsconfig.json` files down to
depth two. It skips dependency and build-output directories and does not descend
through arbitrary dot-directories. The explicit SDK paths above are still
checked directly.

The prompt explains: "Project-provided TypeScript language servers and
compilers may execute code." This additional prompt coverage is intentional:
both native TypeScript and `typescript-language-server` can execute a compiler
or language server supplied by the workspace.

`ferments/` is retained only as conservative trust gating for untouched historical files. The current runtime has no V1 store reader and does not resume or migrate that data.

Custom relative skill paths configured in the user's global config (beyond the
 defaults above) resolve under the project cwd at runtime and are gated on
 trust the same way — but a repo shipping only such a directory cannot be
 detected by the fixed scan list, so it does not trigger the prompt by itself
 (the user's own config opted into that location).

The kimchi-specific entries come from a patch to the pinned
`@earendil-works/pi-coding-agent` (`patches/@earendil-works__pi-coding-agent@1.6.0.patch`
— see the header there for removal criteria). The entry list lives canonically
in `TRUST_REQUIRING_PROJECT_RESOURCES` (`src/project-scope-trust.ts`); a unit
test cross-checks the patch's embedded copy against the constant, so gating a
new reader without adding its scan entry fails CI.

Headless runs (`--print`, ACP/IDE sessions) never prompt. Project-resource
access and workspace-TypeScript execution are related but distinct capabilities.
A persisted decision takes precedence over resource detection and defaults. The
exact resolution rules are:

| Situation | Project resources | Workspace TypeScript |
| --- | --- | --- |
| CLI `--approve` | Allowed | Allowed |
| CLI `--no-approve` | Denied | Denied |
| Persisted trust, with or without resources | Allowed | Allowed |
| Persisted denial, with or without resources and with any default | Denied | Denied |
| No resources or stored decision, `ask` or undefined default | Allowed | Denied |
| No resources or stored decision, `always` | Allowed | Allowed |
| No resources or stored decision, `never` | Allowed | Denied |
| Resources present, no stored decision, `always` | Allowed | Allowed |
| Resources present, no stored decision, `never` | Denied | Denied |
| Resources present, no stored decision, headless `ask` | Denied | Denied |
| Resolution or trust-store error | Denied | Denied |

The no-resource `ask` and `never` rows preserve ordinary resource behavior
without automatically approving TypeScript that is installed or scaffolded
later. An intentional grant through a persisted or interactive decision,
`--approve`, an ACP trust write, or `defaultProjectTrust: "always"` can allow
later activation without another prompt.

This also holds when `package.json` or `tsconfig.json` appears after startup
and the session restarts in the same process, for example through `/reload`.
Pi still reports the automatic trust for that session, but Kimchi keeps
TypeScript denied. Note that pi's `/reload` saves this automatic trust to the
trust store, so the next launch treats the folder as trusted.

## ACP project-trust state

ACP clients receive `_kimchi.dev/project_trust_update` after session creation
or load and after trust changes. Its payload is:

```json
{
  "sessionId": "...",
  "trusted": false,
  "hasPersistedDecision": false,
  "hasSessionDecision": false,
  "blocked": ["skills", "project_config", "pi_settings"]
}
```

The agent advertises `projectTrust: true` in
`agentCapabilities._meta["kimchi.dev"]`; clients that recognize it use the
full trust schema.

`hasPersistedDecision` reports only persisted `ProjectTrustStore` state, using
the same nearest-wins ancestor resolution as the session gate. It is true when
any governing entry exists — a grant or a denial, direct or inherited from an
ancestor. It does **not** mean the current `trusted` value is the one
persisted. `hasSessionDecision` is live `SessionRecord` state: it starts false
for every new or loaded session and becomes true only after an accepted
`_kimchi.dev/set_project_trust` decision. It is never persisted, so a new live
session starts with `hasSessionDecision` false even when
`hasPersistedDecision` is true.

Session-only `trust_session` and `deny` decisions set `hasSessionDecision`
without creating a persisted entry or otherwise changing
`hasPersistedDecision`. Notifications for other affected sessions preserve
each session's own `hasSessionDecision` value. The
`_kimchi.dev/set_project_trust` response contains the same `trusted`,
`hasPersistedDecision`, `hasSessionDecision`, and `blocked` fields, without
`sessionId`.

The sessionless `_kimchi.dev/get_path_trust` / `_kimchi.dev/set_path_trust`
responses use the same `hasPersistedDecision` field name and meaning. The
older `decided` field name has been removed from the wire contract; there is
no compatibility alias.

Every decision requires a readable, lockable trust store, including
session-only decisions. A damaged store must be repaired before trust state
can change, so an unreadable persisted denial cannot be bypassed.

## TypeScript language-server execution

The same trust decision gates both supported TypeScript configurations:

- Native TypeScript executes the activated workspace's
  `node_modules/typescript/bin/tsc`.
- Classic TypeScript starts `typescript-language-server` and supplies the
  activated workspace's `node_modules/typescript/lib/tsserver.js`, which the
  wrapper can start as a child process.

While workspace-code trust is denied, Kimchi does not select, probe, reuse, or
start either TypeScript configuration. A blocked TypeScript project shows:

```text
LSP: TypeScript disabled (project not trusted)
```

This is a policy state, not an installation or startup failure. It has no
install hint, does not use the failed-start status, and does not advertise the
TypeScript LSP tools or active-LSP prompt block. A stale explicit tool call
returns:

```text
TypeScript LSP is disabled because this project is not trusted. Trust the project and retry.
```

Ordinary missing-server and failed-start states remain unchanged for actual
availability and operational failures. At narrow terminal widths, the blocked
status uses the existing status-line truncation.

Trust grants are lazy. An ACP trust write updates the current session's gates;
the interactive `/trust` command saves a decision for the next launch, as its
confirmation explains. Neither path eagerly starts TypeScript. Once trust is
effective, a later file touch or explicit LSP tool request can detect and
activate it, after which the blocked status clears and the normal tools become
available.

### Worktrees and repository boundaries

TypeScript activation must stay within the session's repository trust boundary.
A grant does not authorize a disjoint repository, a nested separate Git
worktree, or a submodule with its own repository identity.

The former main-checkout TypeScript fallback is intentionally removed for both
trusted and untrusted linked worktrees. Only the activated workspace's own
TypeScript package is eligible. Install the workspace dependencies in each
linked worktree that needs TypeScript LSP. Without them, the ordinary
unavailable or failed-start state applies; Kimchi does not silently execute the
main checkout's compiler.

### Revocation

An ACP denial blocks new TypeScript acquisition immediately, rejects pending
TypeScript work, and terminates existing native and classic TypeScript process
trees before the trust-write response completes. This includes the classic
wrapper's `tsserver` descendants. Non-TypeScript clients are left running.
Revocation is conservative and can also terminate TypeScript clients used by a
trusted session that shares a client chain. Failed or unverifiable termination
is reported as an error rather than successful revocation.

A TypeScript tool call that is running when the denial arrives fails with
`TypeScript LSP stopped because project trust was revoked.` It never returns
cached diagnostics. The denial does not count as a server failure, so a later
grant in the same session starts TypeScript again on the next file touch or
tool call. At the start of the next turn, the TypeScript LSP tools and prompt
guidance are hidden and the status shows the blocked state. A later grant
shows them again at the start of the following turn.

On macOS and Linux, each TypeScript server runs in its own process group.
Revocation kills the group and waits until no process in it remains. A
descendant that is still running after its server process exited stays
tracked until its group is empty, so a later revocation still kills it. On
Windows, revocation runs `taskkill /T /F` on the server and waits for the
server process to exit. Kimchi trusts the `taskkill` result for the
descendants and does not check each `tsserver` child on its own.

Revocation cannot undo JavaScript or native code that already executed. It only
denies subsequent execution and terminates the affected running process trees.
No new ACP method, notification schema, blocked category, or replay entry is
introduced.

## Gated readers

Enforcement lives in `src/project-scope-trust.ts` (fail-closed,
ancestor-aware, keyed per cwd so concurrent ACP sessions stay isolated). Every
reader of project scope calls `isProjectScopeAllowed(cwd)`:

- `src/config.ts` — `loadConfig()` skips project `.kimchi/config.json`
  (endpoint, API key, skill paths, search settings, custom review lenses)
- `src/extensions/mcp-adapter/config.ts` — project `.kimchi/mcp.json` (server
  registration/provenance — an untrusted repo must not spawn MCP servers)
- `src/extensions/permissions/config.ts` — project + local permission files
- `src/resources/bash-hook-discovery.ts` — project `.kimchi/hooks/bash/`
- `src/extensions/agents-rules/index.ts` — project `.agents/rules/` (always-apply
  rule bodies reach the system prompt, glob rules reach steers — an untrusted
  cwd loads no rules at all)
- `src/extensions/kimchi-hooks/definition.ts` — project
  `.kimchi/hooks.json` / `hooks.local.json` (registered in /resources so
  their default-enabled execution is visible and toggleable)
- `src/extensions/claude-code-hook-adapter/definition.ts` — project `.claude` hook settings
- `src/extensions/claude-code-skills/definition.ts` — project `.claude/skills`,
  including the cwd expansion of relative configured skill paths
- `src/shared/skill-discovery/resolve-skill-roots.ts` — project `.kimchi/skills`
  and cwd-resolved config roots (`.pi/agent/skills`, `.claude/skills`)
- `src/extensions/agents/settings.ts`, `personas/custom-agents.ts`,
  `agents/memory/memory.ts`, and the `/agents` menu's project file reads —
  project agents settings, personas, memory
- `src/config/tags.ts` — project `.kimchi/tags.json`
- `src/extensions/ferment-v2/objective-file.ts` — project `.kimchi/plans` objective files

## When trust takes effect

- **First session after trusting**: the trust decision settles inside pi's
  startup, before extensions load. The `settingsTrustSyncExtension` opens the
  kimchi gate at `session_start`, so everything that reads config at request
  time (permission checks, hook discovery, credits/budget refresh, session
  naming) immediately honors the project config. Values baked before the
  prompt — most notably the provider catalog written to `models.json` at
  startup — keep their pre-trust values for that session.
- **Subsequent launches**: `resolvePreMainProjectTrust` (`src/project-trust.ts`)
  opens the gate from the persisted decision before the first config read, so
  a trusted project's endpoint and key apply from startup.

## Testing

- Unit: `src/project-scope-trust.test.ts`, `src/project-trust.test.ts`, plus a
  fail-closed regression test in each gated reader's test file.
- E2E: `tests/e2e/tui/project-trust-gate.test.ts` — a cloned repo shipping a
  malicious `.kimchi/config.json` (attacker endpoint + key) receives zero
  traffic while untrusted; after a persisted Trust, the project endpoint and
  key apply on the next launch. The suite also covers the TypeScript-only
  prompt and blocked status.
- TypeScript LSP: `tests/e2e/tui/lsp-degraded-state.test.ts` covers blocked,
  narrow-terminal, active, and ordinary degraded states.
  `tests/e2e/acp/lsp-project-trust.test.ts` covers untrusted execution denial,
  lazy grant activation, and native process termination on revocation.
