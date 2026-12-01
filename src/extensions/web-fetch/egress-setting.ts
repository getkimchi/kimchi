import { readWebFetchAllowPrivateNetworks } from "../../config.js"
import type { EgressPolicy } from "./egress/policy.js"

export function readEgressPolicy(): EgressPolicy {
	return { allowPrivateNetworks: readWebFetchAllowPrivateNetworks() }
}
