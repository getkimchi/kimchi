import { createHash } from "node:crypto"
import { join } from "node:path"
import { ModelsError } from "@earendil-works/pi-ai/utils/models-error"
import { type ModelRuntime, readStoredCredential } from "@earendil-works/pi-coding-agent"
import { effectiveStoredOAuthExpiryMs, isInvalidGrantError } from "../cli-auth/oauth.js"
import { resolveEffectiveApiKey, resolveEndpoints } from "../config.js"
import { KIMCHI_PROVIDER_ID } from "../kimchi-provider.js"
import { initOrgPolicy, normalizePolicyEndpoint, type OrgPolicyResult } from "../org-policy.js"
import { type GatewayCredentials, loginAuthPath, resolveGatewayCredentials } from "./gateway-credentials.js"
import {
	oauthCredentialFingerprint,
	oauthReportingGrant,
	type RefreshAwareCredentialResolution,
	resolveRefreshAwareKimchiAuth,
} from "./refresh-aware-credential.js"

type InstallOAuth = (runtime: ModelRuntime, authPath: string) => void
export type StartupOAuthPolicyPreflight = { authPath: string; fingerprint: string } & (
	| { resolution: RefreshAwareCredentialResolution }
	| { error: unknown }
)

type Target = {
	credential: GatewayCredentials
	endpoint: string
	authPath: string
	oauth?: { fingerprint: string; grant: string; expires: number }
}

function sameTarget(a: Target | undefined, b: Target): boolean {
	return (
		a !== undefined &&
		a.endpoint === b.endpoint &&
		a.authPath === b.authPath &&
		a.credential.source === b.credential.source &&
		a.credential.token === b.credential.token &&
		a.credential.organizationId === b.credential.organizationId &&
		a.oauth?.fingerprint === b.oauth?.fingerprint
	)
}

/** One account per CLI/ACP launch. Never derive the policy target from an ACP request's cwd. */
export class OrgPolicyLifecycle {
	private settled?: Target
	private pending?: { target: Target; task: Promise<void> }
	private warnedMissingOrg?: string
	private retryPolicy = false
	private requestGeneration = 0

	constructor(
		private readonly paths: { cwd: string; agentDir: string; cachePath?: string },
		private readonly installOAuth: InstallOAuth,
	) {}

	private readTarget(): Target {
		const authPath = loginAuthPath(this.paths.agentDir)
		const credential = resolveGatewayCredentials({ apiKey: resolveEffectiveApiKey(this.paths.cwd) ?? "" }, { authPath })
		let endpoint = ""
		try {
			endpoint = normalizePolicyEndpoint(resolveEndpoints({ cwd: this.paths.cwd }).platformApiUrl)
		} catch {
			// For example, self-hosted mode before discovery: report an unavailable policy.
		}
		const target: Target = { credential, endpoint, authPath }
		if (credential.source === "oauth") {
			const stored = readStoredCredential(KIMCHI_PROVIDER_ID, authPath)
			if (stored?.type === "oauth" && stored.access === credential.token) {
				target.oauth = {
					fingerprint: oauthCredentialFingerprint(stored),
					grant: oauthReportingGrant(authPath, stored),
					expires: effectiveStoredOAuthExpiryMs(stored),
				}
			}
		}
		return target
	}

	async startup({
		renewOAuth = true,
	}: {
		renewOAuth?: boolean
	} = {}): Promise<StartupOAuthPolicyPreflight | undefined> {
		const initial = this.readTarget()
		let preflight: StartupOAuthPolicyPreflight | undefined
		if (renewOAuth && initial.oauth) {
			const { authPath } = initial
			try {
				const resolution = await resolveRefreshAwareKimchiAuth(
					{ authPath, modelsPath: join(this.paths.agentDir, "models.json") },
					(runtime) => this.installOAuth(runtime, authPath),
				)
				if (resolution.credential?.type === "oauth") {
					preflight = { authPath, fingerprint: oauthCredentialFingerprint(resolution.credential), resolution }
				}
			} catch (error) {
				preflight = { authPath, fingerprint: initial.oauth.fingerprint, error }
			}
		}
		const current = this.readTarget()
		await this.refreshTarget(current, {
			failure:
				preflight && "error" in preflight && sameTarget(initial, current)
					? preflight.error instanceof ModelsError && isInvalidGrantError(preflight.error.cause)
						? "oauth-revoked"
						: "oauth-refresh"
					: undefined,
		})
		return preflight
	}

	/** Apply a deliberate sign-in even when it happens to reuse the same credential. */
	refresh(options?: { onlyIfChanged?: boolean; failure?: "oauth-refresh" | "oauth-revoked" }): Promise<void> {
		return this.refreshTarget(this.readTarget(), options)
	}

	private refreshTarget(
		target: Target,
		options: { onlyIfChanged?: boolean; failure?: "oauth-refresh" | "oauth-revoked" } = {},
	): Promise<void> {
		if (this.pending && sameTarget(this.pending.target, target) && !options.failure) return this.pending.task
		if (
			options.onlyIfChanged &&
			!options.failure &&
			!this.retryPolicy &&
			!this.pending &&
			sameTarget(this.settled, target)
		)
			return Promise.resolve()
		const generation = ++this.requestGeneration
		const task = Promise.resolve()
			.then(() => this.resolve(target, generation, options.failure))
			.finally(() => {
				if (this.pending?.task === task) this.pending = undefined
			})
		this.pending = { target, task }
		return task
	}

	private async resolve(
		target: Target,
		generation: number,
		failure?: "oauth-refresh" | "oauth-revoked",
	): Promise<void> {
		if (generation !== this.requestGeneration) return this.pending?.task
		const { credential, endpoint } = target
		const ownTask = this.pending?.task
		if (!failure && target.oauth && target.oauth.expires <= Date.now()) failure = "oauth-refresh"
		const grant = target.oauth?.grant ?? credential.token
		const reportingIdentity = createHash("sha256")
			.update(JSON.stringify([credential.source, endpoint, credential.organizationId, grant]))
			.digest("hex")
		const result = await initOrgPolicy(credential, {
			endpoint,
			cachePath: this.paths.cachePath,
			preflightFailure: failure,
			reportingIdentity,
			isCurrent: () => generation === this.requestGeneration && sameTarget(target, this.readTarget()),
		})
		if (!result) {
			const newer = this.pending
			if (newer && newer.task !== ownTask) return newer.task
			if (!sameTarget(target, this.readTarget())) await this.refresh({ onlyIfChanged: true })
			return
		}
		// A failed renewal is not settled: a later successful preflight can use
		// the same bearer if the failure was transient.
		this.retryPolicy = failure !== undefined
		this.settled = target
		this.report(result, credential)
	}

	private report(result: OrgPolicyResult, credential: GatewayCredentials): void {
		if (
			result.kind === "unavailable" &&
			result.reason === "missing-org" &&
			this.warnedMissingOrg !== credential.token
		) {
			this.warnedMissingOrg = credential.token
			console.error("[policy] No organization selected. Sign in to Kimchi again and select an organization.")
		}
		if (process.env.KIMCHI_DEBUG_AUTH === "1") console.error({ event: "kimchi.org_policy", ...result })
	}
}

// The process entrypoint supplies the launch paths; imported commands and
// extensions stay inert in unit tests or hosts that don't run CLI bootstrap.
let lifecycle: OrgPolicyLifecycle | undefined
let activeSignInTransitions = 0

/** Idle background wakes must not start while the effective sign-in is being applied. */
export function isOrgPolicySignInInProgress(): boolean {
	return activeSignInTransitions > 0
}

export async function withOrgPolicySignInTransition<T>(apply: () => Promise<T>): Promise<T> {
	activeSignInTransitions++
	try {
		return await apply()
	} finally {
		activeSignInTransitions--
	}
}

export function installOrgPolicyLifecycle(coordinator: OrgPolicyLifecycle): void {
	lifecycle = coordinator
}

export async function refreshOrgPolicyAfterLogin(): Promise<void> {
	await lifecycle?.refresh()
}

export async function ensureOrgPolicyCurrent(failure?: "oauth-refresh" | "oauth-revoked"): Promise<void> {
	await lifecycle?.refresh({ onlyIfChanged: true, failure })
}
