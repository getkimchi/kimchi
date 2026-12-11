import { createHash } from "node:crypto"
import { join } from "node:path"
import { ModelsError } from "@earendil-works/pi-ai/utils/models-error"
import { type ModelRuntime, readStoredCredential } from "@earendil-works/pi-coding-agent"
import { effectiveStoredOAuthExpiryMs, isInvalidGrantError } from "../cli-auth/oauth.js"
import { resolveEffectiveApiKey, resolveEndpoints } from "../config.js"
import { KIMCHI_PROVIDER_ID } from "../kimchi-provider.js"
import { initOrgPolicy, normalizePolicyEndpoint, type OrgPolicyResult } from "../org-policy.js"
import { type GatewayCredentials, loginAuthPath, resolveGatewayCredentials } from "./gateway-credentials.js"
import { type RefreshAwareCredentialResolution, resolveRefreshAwareKimchiAuth } from "./refresh-aware-credential.js"

type InstallOAuth = (runtime: ModelRuntime, authPath: string) => void
export type StartupOAuthPolicyPreflight = { resolution: RefreshAwareCredentialResolution } | { error: unknown }

type Target = { credential: GatewayCredentials; endpoint: string; authPath: string }
export interface PolicyOAuthRotation {
	previousAccessToken: string
	accessToken: string
}

function sameTarget(a: Target | undefined, b: Target): boolean {
	return (
		a?.endpoint === b.endpoint &&
		a.authPath === b.authPath &&
		a.credential.source === b.credential.source &&
		a.credential.token === b.credential.token &&
		a.credential.organizationId === b.credential.organizationId
	)
}

/** One account per CLI/ACP launch. Never derive the policy target from an ACP request's cwd. */
export class OrgPolicyLifecycle {
	private settled?: Target & { reportingIdentity: string }
	private pending?: { target: Target; task: Promise<void> }
	private warnedMissingOrg?: string
	private retryPolicy = false
	private requestGeneration = 0
	private rotation?: PolicyOAuthRotation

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
		return { credential, endpoint, authPath }
	}

	async startup(): Promise<StartupOAuthPolicyPreflight | undefined> {
		const initial = this.readTarget()
		let preflight: StartupOAuthPolicyPreflight | undefined
		if (initial.credential.source === "oauth") {
			try {
				preflight = {
					resolution: await resolveRefreshAwareKimchiAuth(
						{ authPath: initial.authPath, modelsPath: join(this.paths.agentDir, "models.json") },
						(runtime) => this.installOAuth(runtime, initial.authPath),
					),
				}
			} catch (error) {
				preflight = { error }
			}
		}
		await this.refresh({
			failure:
				preflight && "error" in preflight && sameTarget(initial, this.readTarget())
					? preflight.error instanceof ModelsError && isInvalidGrantError(preflight.error.cause)
						? "oauth-revoked"
						: "oauth-refresh"
					: undefined,
		})
		return preflight
	}

	/** Apply a deliberate sign-in even when it happens to reuse the same credential. */
	refresh(
		options: {
			onlyIfChanged?: boolean
			failure?: "oauth-refresh" | "oauth-revoked"
			rotation?: PolicyOAuthRotation
		} = {},
	): Promise<void> {
		const target = this.readTarget()
		if (this.pending && sameTarget(this.pending.target, target) && !options.failure) return this.pending.task
		if (
			options.onlyIfChanged &&
			!options.failure &&
			!this.retryPolicy &&
			!this.pending &&
			sameTarget(this.settled, target)
		)
			return Promise.resolve()
		if (options.rotation) this.rotation = options.rotation
		const generation = ++this.requestGeneration
		const task = Promise.resolve()
			.then(() => this.resolve(target, generation, options.failure, this.rotation))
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
		rotation?: PolicyOAuthRotation,
	): Promise<void> {
		if (generation !== this.requestGeneration) return this.pending?.task
		const { credential, endpoint } = target
		const ownTask = this.pending?.task
		let grant = credential.token
		if (credential.source === "oauth") {
			const stored = readStoredCredential(KIMCHI_PROVIDER_ID, target.authPath)
			if (stored?.type === "oauth" && stored.access === credential.token) {
				if (!failure && effectiveStoredOAuthExpiryMs(stored) <= Date.now()) failure = "oauth-refresh"
				grant = stored.refresh || stored.access
			}
		}
		const previous = this.settled
		const sameRenewedLogin =
			credential.source === "oauth" &&
			(sameTarget(previous, target) ||
				(rotation?.accessToken === credential.token &&
					previous?.credential.token === rotation.previousAccessToken &&
					sameTarget(previous, { ...target, credential: { ...credential, token: rotation.previousAccessToken } })))
		const reportingIdentity =
			sameRenewedLogin && previous
				? previous.reportingIdentity
				: createHash("sha256")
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
		this.settled = { ...target, reportingIdentity }
		if (rotation && this.rotation === rotation) this.rotation = undefined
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

export function installOrgPolicyLifecycle(coordinator: OrgPolicyLifecycle): void {
	lifecycle = coordinator
}

export async function refreshOrgPolicyAfterLogin(): Promise<void> {
	await lifecycle?.refresh()
}

export async function ensureOrgPolicyCurrent(
	failure?: "oauth-refresh" | "oauth-revoked",
	rotation?: PolicyOAuthRotation,
): Promise<void> {
	await lifecycle?.refresh({ onlyIfChanged: true, failure, rotation })
}
