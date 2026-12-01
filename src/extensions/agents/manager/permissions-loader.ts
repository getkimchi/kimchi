import type * as PermissionsModule from "../../permissions/index.js"

let permissionsModule: Promise<typeof PermissionsModule> | undefined

// The import is dynamic on purpose: a static one closes a cycle
// (permissions/index -> remote-run/runner -> agents/index -> agent-runner).
// One shared promise: a second import() while the first is still evaluating
// can return a partial module from Vitest's module runner.
export function loadPermissionsModule(): Promise<typeof PermissionsModule> {
	permissionsModule ??= import("../../permissions/index.js")
	return permissionsModule
}
