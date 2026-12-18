import { isProjectScopeAllowed } from "../../project-scope-trust.js"

export const DAP_PROJECT_TRUST_ERROR =
	"DAP requires project trust because debugging executes adapter and repository code. Trust this project and retry."

export function isDapProjectTrusted(cwd: string): boolean {
	return isProjectScopeAllowed(cwd)
}

export class DapProjectTrustError extends Error {
	constructor() {
		super(DAP_PROJECT_TRUST_ERROR)
		this.name = "DapProjectTrustError"
	}
}

export function assertDapProjectTrusted(cwd: string): void {
	if (!isDapProjectTrusted(cwd)) {
		throw new DapProjectTrustError()
	}
}
