/**
 * Work-scope capture, storage and identity verification live in the bridge library
 * (src/reconcile/work-attribution/scope.ts at the pinned commit), whose cache is the single
 * verification context this process uses: the reconcile pass and message-time attribution
 * share it, so one api-key verification serves both. This module re-exposes that
 * implementation under the import path Kimchi's remaining code uses — the package export map
 * has no deep paths — with local delegating declarations so tests can spy on the same names.
 * Nothing here caches, verifies or stores on its own.
 */
import {
	captureWorkAccount as bridgeCaptureWorkAccount,
	captureWorkScope as bridgeCaptureWorkScope,
	isWorkAccount as bridgeIsWorkAccount,
	isWorkScope as bridgeIsWorkScope,
	readWorkScope as bridgeReadWorkScope,
	sameWorkAccount as bridgeSameWorkAccount,
	sameWorkScope as bridgeSameWorkScope,
	saveNewWorkScope as bridgeSaveNewWorkScope,
	workCredential as bridgeWorkCredential,
	workRepository as bridgeWorkRepository,
	type WorkAccount,
	type WorkAccountSnapshot,
	type WorkScope,
	type WorkScopeSnapshot,
} from "@getkimchi/kimchi-bridge/reconcile"

export type { WorkAccount, WorkAccountSnapshot, WorkScope, WorkScopeSnapshot }

export function workRepository(cwd: string): Promise<string> {
	return bridgeWorkRepository(cwd)
}

export function sameWorkScope(left: WorkScope, right: WorkScope): boolean {
	return bridgeSameWorkScope(left, right)
}

export function isWorkScope(value: unknown): value is WorkScope {
	return bridgeIsWorkScope(value)
}

export async function captureWorkScope(cwd: string): Promise<WorkScopeSnapshot | undefined> {
	return bridgeCaptureWorkScope(cwd)
}

export function readWorkScope(workId: string): WorkScope | undefined {
	return bridgeReadWorkScope(workId)
}

/** Only call for a work created in this process. Its original account and repository are immutable. */
export function saveNewWorkScope(workId: string, scope: WorkScope): void {
	bridgeSaveNewWorkScope(workId, scope)
}

export function isWorkAccount(value: unknown): value is WorkAccount {
	return bridgeIsWorkAccount(value)
}

export function sameWorkAccount(left: WorkAccount, right: WorkAccount): boolean {
	return bridgeSameWorkAccount(left, right)
}

export function workCredential(cwd: string): string {
	return bridgeWorkCredential(cwd)
}

export async function captureWorkAccount(cwd: string): Promise<WorkAccountSnapshot | undefined> {
	return bridgeCaptureWorkAccount(cwd)
}
