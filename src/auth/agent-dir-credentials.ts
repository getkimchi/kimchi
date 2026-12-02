import { resolve } from "node:path"
import type { CredentialStore } from "@earendil-works/pi-ai"
import { ModelRuntime } from "@earendil-works/pi-coding-agent"
import { AuthStorage } from "../../node_modules/@earendil-works/pi-coding-agent/dist/core/auth-storage.js"
import { defaultAgentDir, explicitAgentDir } from "../agent-dir.js"
import { isKimchiProvider } from "../kimchi-provider.js"
import { loginAuthPath } from "./gateway-credentials.js"

/** Pi normally keeps every provider in one auth.json. Only Kimchi providers share the home login. */
export function agentDirCredentials(local: CredentialStore, login: CredentialStore): CredentialStore {
	const store = (id: string) => (isKimchiProvider(id) ? login : local)
	return {
		read: (id, options) => store(id).read(id, options),
		modify: (id, fn, options) => store(id).modify(id, fn, options),
		delete: (id, options) => store(id).delete(id, options),
		async list(options) {
			const [stage, home] = await Promise.all([local.list(options), login.list(options)])
			return [
				...stage.filter(({ providerId }) => !isKimchiProvider(providerId)),
				...home.filter(({ providerId }) => isKimchiProvider(providerId)),
			]
		},
	}
}

/** Pi's interactive main constructs its own ModelRuntime. ACP uses the same factory. */
export function installAgentDirCredentials(): void {
	const agentDir = explicitAgentDir()
	if (!agentDir || resolve(agentDir) === defaultAgentDir()) return
	const stagePath = resolve(agentDir, "auth.json")
	const create = ModelRuntime.create.bind(ModelRuntime)
	ModelRuntime.create = (options = {}) => {
		if (options.credentials || (options.authPath && resolve(options.authPath) !== stagePath)) return create(options)
		const loginPath = loginAuthPath(agentDir)
		if (loginPath === stagePath) return create(options)
		return create({
			...options,
			credentials: agentDirCredentials(AuthStorage.create(stagePath), AuthStorage.create(loginPath)),
		})
	}
}
