# Gateway connectors in `/mcp`

## Purpose

The MCP gateway exposes one MCP endpoint, but users think in terms of the services behind it. `/mcp` therefore lists gateway connections individually, shows their tools and the caller's auth state, and offers a connect action when needed. Local MCP servers keep their current behavior.

Gateway connection identity comes from the control-plane registry. Runtime tool-name prefixes are a routing detail and are never parsed to infer connector identity.

## Data sources

All requests use the same credential and region resolution as model/gateway traffic (`resolveGatewayCredentials`, `gatewayAuthHeaders`, `resolveEndpoints`). API-key credentials resolve their organization with `verifyApiKey()`. OAuth credentials carry the selected organization and its routing header.

| Operation | API | Used for |
| --- | --- | --- |
| List connections | `GET {api}/ai-optimizer/v1beta/organizations/{org}/mcp-gateway-admin/connections` | Connection id, name, server URI, auth type, OAuth app id, tool policy |
| List connection tools | `GET {api}/ai-optimizer/v1beta/organizations/{org}/mcp-gateway-admin/connections/{id}/tools` | Unprefixed tool names, descriptions and read-only hints |
| List/get OAuth apps | `GET {api}/ai-optimizer/v1beta/organizations/{org}/oauth-apps[/{id}]` | Per-user `callerState` and OAuth metadata |
| Start login | `POST {api}/ai-optimizer/v1beta/organizations/{org}/oauth-apps/{id}/login:start` | Browser authorize URL and single-use state |
| Complete login | `POST {api}/ai-optimizer/v1beta/oauth-apps/login:complete` | Hosted console callback exchanges `code` and `state` |
| Disconnect | `DELETE {api}/ai-optimizer/v1beta/organizations/{org}/oauth-apps/{id}/connection` | Removes the caller's token only |

`{api}` is the region's Cast AI API origin. List calls use cursor pagination and the existing HTTP retry/timeout helpers.

## Connector model

A connection contributes:

- `id`: stable connector identity.
- `name`: display name, unique among live org connections.
- `serverUri`: remote MCP endpoint.
- `auth`: the configured auth branch. Only `oauthApp` needs per-member login; `basic`, `token`, `header` and `clientCredentials` are organization-level credentials.
- `defaultToolPolicy`, `allowedToolNames`, `blockedToolNames`: display and policy context. They do not replace local permission checks.
- `tools`: the connection's own unprefixed names, descriptions and read-only hints.
- `authStatus`: derived from the OAuth app's `callerState` for OAuth connections.

`CONNECTION_STATE_UNSPECIFIED` means the caller has never connected; `DISCONNECTED` means a stored grant was rejected or removed; `ERROR` means a refresh failed; `CONNECTED` means the gateway can resolve the caller's token.

The registry lists connections even when the caller has not authorized them. Runtime availability is narrower: the gateway only routes to OAuth connections the caller has connected. A tool-list response can come from the organization's stored list, so it must not be used as proof of authentication.

## Runtime availability and retry

A listed connector is configuration and identity, not proof that the gateway can currently expose a tool. Only the authenticated live runtime tool list decides availability; registry entries, OAuth status and old disk metadata do not admit tools.

The injected gateway is an optional runtime candidate. Startup discovery publishes it to the live server and tool state only when the list contains at least one publishable tool. A successful empty list, missing authorization, aggregation error or timeout leaves it dormant without a failed server row or startup warning. Other configured MCP servers and explicitly configured gateways retain their normal discovery behavior and diagnostics.

- `/mcp status` and the `/mcp` panel keep the organization section and connector sign-in actions visible while dormant. **No organization connector tools available** is neutral availability text, not an outage.
- With no local MCP servers, the same provider-backed panel remains available rather than opening server-setup presets.
- Run `/mcp reconnect kimchi-mcp-gateway`, or press **Ctrl+R** on a connector row in the terminal panel, to retry live discovery. Expanding a connector only loads its metadata and does not retry the runtime.
- A successful sign-in or disconnect refreshes the same session. Confirmed-empty results remove stale routes and metadata; a disconnect also drops the previous runtime catalog if the follow-up list fails.
- A completed OAuth grant remains successful even when runtime discovery has not recovered. Use the retry action later, or contact an organization admin when organization-managed discovery continues to fail.

## OAuth flow

1. The harness reads the caller's current `callerState`. If it is already `CONNECTED`, the harness refuses to start: polling cannot tell a new sign-in from the existing one, so the user disconnects first. Otherwise it posts the connection's OAuth app id and `{webAppUrl}/oauth/callback` to `login:start`.
2. The response contains `authorizeUri` and a short-lived single-use `state`. The service owns PKCE and binds the state to org, app and user.
3. The harness opens `authorizeUri` in the browser. After consent, the provider redirects to the console callback.
4. The console callback posts the provider's `code` and the returned `state` to `login:complete`.
5. The harness polls the OAuth app with the original credential until `callerState` becomes `CONNECTED`, then refreshes the optional gateway candidate through the adapter's supported admission path. Only a completed sign-in sets `CONNECTED`; `ERROR` and `DISCONNECTED` come from earlier token refreshes and a failed sign-in leaves the state unchanged, so neither ends the wait. The wait lasts 10 minutes, the backend's default login-state lifetime. A timeout or cancellation leaves the connector disconnected and does not alter the catalog.

Disconnecting removes the caller's token from local storage only. It does not revoke the grant at the provider.

## Boundaries

- Credentials, OAuth state, authorization codes and callback query strings are never logged, persisted, or exposed to the model.
- Each poll and auth action runs with the same user credential that started the flow. No cross-user token or state reuse.
- Tool names, argument schemas, direct-tool configuration, read-only classification, permissions and project trust keep their existing semantics.
- The adapter gains a generic external-catalog/panel provider. Kimchi-specific API paths, auth policy, and response mapping stay in the harness.
- `/mcp`, headless `mcp status`, and ACP consume the same connector model. Search may prefer the gateway as a server, but never renames tools or bypasses permissions.
- The injected gateway is a runtime candidate only after credentials resolve. It becomes a live runtime server after a valid list yields usable tools; dormant candidates keep connector management available without exposing phantom tools. Hiding its `/resources` toggle does not change authorization or tool-policy enforcement.
