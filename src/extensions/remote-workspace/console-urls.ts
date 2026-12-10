import { resolveEndpoints } from "../../config.js"

function consoleUrl(path: string, orgId: string): string {
	const base = resolveEndpoints().webAppUrl.replace(/\/+$/, "")
	return `${base}${path}?org=${encodeURIComponent(orgId)}`
}

export function consoleWorkspacesUrl(orgId: string): string {
	return consoleUrl("/workspaces", orgId)
}

export function consoleTemplatesNewUrl(orgId: string): string {
	return consoleUrl("/workspace-templates/new", orgId)
}

export function consoleSecretsUrl(orgId: string): string {
	return consoleUrl("/secrets", orgId)
}
