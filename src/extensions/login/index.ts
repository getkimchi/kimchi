import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { registerBunOAuthFlows } from "@earendil-works/pi-ai/bun-oauth"
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import stripJsonComments from "strip-json-comments"
import { prepareActivePromptKimchiCredential } from "../../auth/active-prompt-refresh.js"
import { loginAuthPath } from "../../auth/gateway-credentials.js"
import { ensureOrgPolicyCurrent } from "../../auth/org-policy-lifecycle.js"
import { releasePreparedOAuthCredential } from "../../auth/short-lived-credential-handoff.js"
import { loadConfig } from "../../config.js"
import { isKimchiProvider, KIMCHI_PROVIDER_ID } from "../../kimchi-provider.js"
import { chatCompletionsApi } from "../../models.js"
import { IS_ACP_MODE } from "../../modes/acp/state.js"
import { needsOrgPolicyRebind } from "../../resources/filter.js"
import { refreshBillingStatusFromConfig } from "../billing/status.js"
import { createGatewayCodexProvider, registerGatewayCodexApi } from "./codex-gateway.js"
import { createKimchiProviderOAuth } from "./flow.js"

function readCachedSubProviders(agentDir: string): string[] {
	const modelsPath = join(agentDir, "models.json")
	if (!existsSync(modelsPath)) return []
	try {
		const content = readFileSync(modelsPath, "utf8").replace(/^\uFEFF/, "")
		const config = JSON.parse(stripJsonComments(content, { trailingCommas: true })) as {
			providers?: Record<string, unknown>
		}
		return Object.keys(config.providers ?? {}).filter(
			(providerId) => providerId !== KIMCHI_PROVIDER_ID && isKimchiProvider(providerId),
		)
	} catch (error) {
		console.error(
			`[login] Could not read cached model providers: ${error instanceof Error ? error.message : String(error)}`,
		)
		return []
	}
}

export default function loginExtension(pi: ExtensionAPI): void {
	const agentDir = process.env.KIMCHI_CODING_AGENT_DIR
	if (!agentDir) return

	// Builtin providers are disabled globally; explicitly restore the approved subscription provider.
	registerBunOAuthFlows()
	registerGatewayCodexApi()
	pi.registerProvider(createGatewayCodexProvider())

	// Apply a custom llmEndpoint as an in-memory baseUrl override for the kimchi-dev provider.
	// This routes chat requests to the override even when the metadata refresh falls back to the
	// cached (gateway) models.json — without persisting a project-local endpoint into the global
	// models.json. Only set when explicitly configured so the default gateway keeps flowing.
	const { customLlmEndpoint } = loadConfig()
	const authPath = loginAuthPath(agentDir)
	const kimchiOAuth = createKimchiProviderOAuth(authPath)
	const sessionOAuthByRegistry = new WeakMap<object, typeof kimchiOAuth>()
	const sessionOAuthFor = (owner: object) => {
		let oauth = sessionOAuthByRegistry.get(owner)
		if (!oauth) {
			oauth = createKimchiProviderOAuth(authPath, owner)
			sessionOAuthByRegistry.set(owner, oauth)
		}
		return oauth
	}

	const kimchiProvider: Parameters<typeof pi.registerProvider>[1] = { oauth: kimchiOAuth }
	if (customLlmEndpoint) {
		kimchiProvider.baseUrl = chatCompletionsApi(customLlmEndpoint)
	}
	pi.registerProvider(KIMCHI_PROVIDER_ID, kimchiProvider)
	// Initial enabledModels resolution runs before session_start, so cached children need OAuth now.
	for (const providerId of readCachedSubProviders(agentDir)) {
		pi.registerProvider(providerId, { oauth: kimchiOAuth })
	}

	pi.on("input", async (event, ctx) => {
		// Limit the preflight to original TUI prompts. ACP refreshes at its
		// session/prompt adapter, where a revoked grant becomes -32000 instead
		// of an extension error. Other sources retain their existing auth path.
		if (event.source !== "interactive" || ctx.mode !== "tui") return
		const preparation = await prepareActivePromptKimchiCredential(
			{ authPath, modelsPath: join(agentDir, "models.json") },
			(runtime, owner) => {
				runtime.registerProvider(KIMCHI_PROVIDER_ID, {
					...kimchiProvider,
					oauth: sessionOAuthFor(owner ?? ctx.modelRegistry),
				})
			},
			ctx.model?.provider,
			ctx.modelRegistry,
		)
		await ensureOrgPolicyCurrent(
			preparation === "oauth_revoked"
				? "oauth-revoked"
				: preparation === "oauth_refresh_failed"
					? "oauth-refresh"
					: undefined,
		)
		if (preparation !== "ready") releasePreparedOAuthCredential(authPath, ctx.modelRegistry)
		if (preparation === "ready" && needsOrgPolicyRebind(ctx.sessionManager)) {
			releasePreparedOAuthCredential(authPath, ctx.modelRegistry)
			ctx.ui.notify("Organization policy changed. Run /reload before continuing.", "warning")
			return { action: "handled" as const }
		}
		if (preparation === "oauth_revoked") {
			ctx.ui.notify("OAuth refresh was rejected. Run /login to sign in again.", "error")
			return { action: "handled" as const }
		}
		if (preparation === "oauth_refresh_failed") {
			ctx.ui.notify("OAuth refresh failed. Retry this prompt; sign-in is not required.", "error")
			return { action: "handled" as const }
		}
		if (preparation === "credential_sync_failed") {
			ctx.ui.notify(
				"OAuth refresh succeeded, but the active credential could not be saved. Retry this prompt; sign-in is not required.",
				"error",
			)
			return { action: "handled" as const }
		}
	})

	pi.on("agent_settled", (_event, ctx) => {
		// ACP releases at its own run boundary, after retries and held plan-review
		// continuations. Native RPC and ACP-spawned workers retain this cleanup.
		if (IS_ACP_MODE) return
		// Preserve the short-lived replacement through every model request and tool
		// continuation in this prompt, then allow the next prompt to rotate normally.
		releasePreparedOAuthCredential(authPath, ctx.modelRegistry)
	})

	// Register the same OAuth handler for every Kimchi-managed sub-provider
	// (kimchi-dev/* and kimchi-experimental) so that authStorage.getApiKey can
	// resolve their credentials (stored as type: "oauth"). This runs on every
	// session_start because sub-providers may not exist yet at initial load
	// (they're created by updateModelsConfig from the metadata API).
	pi.on("session_start", (_event, ctx) => {
		if (loadConfig().apiKey) {
			void refreshBillingStatusFromConfig({ mode: "forced" })
		}
		if (IS_ACP_MODE) {
			// ACP rebinds parent-session callbacks after extension loading
			// (acp-compat rule 10). Native RPC and ACP-spawned subagents still
			// need these registrations and do not run that ACP rebinding.
			return
		}
		const sessionOAuth = sessionOAuthFor(ctx.modelRegistry)
		pi.registerProvider(KIMCHI_PROVIDER_ID, { ...kimchiProvider, oauth: sessionOAuth })
		const subProviders = new Set(
			ctx.modelRegistry
				.getAll()
				.map((m) => m.provider)
				.filter((p) => p !== KIMCHI_PROVIDER_ID && isKimchiProvider(p)),
		)
		for (const subProviderId of subProviders) {
			pi.registerProvider(subProviderId, { oauth: sessionOAuth })
		}
	})
}
