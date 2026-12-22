import { readWebFetchAllowPrivateNetworks } from "../../config.js"
import type { EgressPolicy } from "./egress/policy.js"

function readProxyHostnameConnect(env: NodeJS.ProcessEnv = process.env): boolean {
	const value = env.KIMCHI_WEB_FETCH_PROXY_HOSTNAME_CONNECT?.trim().toLowerCase()
	return value === "1" || value === "true"
}

export function readEgressPolicy(): EgressPolicy {
	return {
		allowPrivateNetworks: readWebFetchAllowPrivateNetworks(),
		proxyHostnameConnect: readProxyHostnameConnect(),
	}
}
