// Reads the stored Kimchi credential without pi-mono, because `--ssh-proxy`
// runs from entry.ts before pi-mono may load (see entry-import-graph.test.ts).
// gateway-credentials.ts reads the same entry through pi-mono for the app.

import { readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { KIMCHI_PROVIDER_ID } from "../kimchi-provider.js"
import type { BearerCredentials } from "./gateway-credentials.js"

/** Same dir entry.ts later sets as KIMCHI_CODING_AGENT_DIR. */
export function defaultStoredAuthPath(env: NodeJS.ProcessEnv, home: string): string {
	const agentDir = env.KIMCHI_CODING_AGENT_DIR
	return agentDir ? resolve(agentDir, "auth.json") : join(home, ".config", "kimchi", "harness", "auth.json")
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined
}

/** auth.json is user-editable, so any read or shape problem means "no credential". */
export function readStoredBearer(authPath: string): BearerCredentials | undefined {
	let parsed: unknown
	try {
		parsed = JSON.parse(readFileSync(authPath, "utf8"))
	} catch {
		return undefined
	}
	if (!isRecord(parsed)) return undefined
	const entry = parsed[KIMCHI_PROVIDER_ID]
	if (!isRecord(entry)) return undefined

	if (entry.type === "oauth") {
		const token = nonEmptyString(entry.access)
		return token ? { token, organizationId: nonEmptyString(entry.orgId) } : undefined
	}
	if (entry.type === "api_key") {
		const token = nonEmptyString(entry.key)
		return token ? { token } : undefined
	}
	return undefined
}
