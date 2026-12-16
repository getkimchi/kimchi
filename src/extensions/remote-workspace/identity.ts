/**
 * The verified identity behind an API key, kept in module memory. One kimchi process runs
 * /remote-workspaces many times, and the key rarely changes between runs, so later runs skip
 * the verify call. Surface-free. The key stays in memory only.
 */

export interface Identity {
	orgId: string
	userId: string | undefined
}

let kept: { key: string; identity: Promise<Identity> } | undefined

/** For tests: forget the kept identity. */
export function resetIdentityCache(): void {
	kept = undefined
}

/** Returns the kept identity for this token and endpoint, or runs `verify` and keeps a success. */
export function keptIdentity(
	token: string,
	endpoint: string | undefined,
	verify: () => Promise<Identity>,
): Promise<Identity> {
	// Two keys of one org can belong to different users, so the token is part of the key.
	const key = `${endpoint ?? ""}\n${token}`
	if (kept?.key === key) return kept.identity
	// The promise is kept, not the value, so calls made while it is pending share one request.
	const identity = verify()
	const entry = { key, identity }
	kept = entry
	// A failed verify must not stick. Only this entry is dropped, never a newer one.
	identity.catch(() => {
		if (kept === entry) kept = undefined
	})
	return identity
}
