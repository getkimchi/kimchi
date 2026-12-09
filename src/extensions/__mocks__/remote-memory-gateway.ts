/**
 * Instance-scoped fake for the hosted memory gateway. Every test that needs
 * Remote behavior uses this one class instead of hand-rolling partial fetch
 * or context mocks; state lives on the instance, so parallel tests cannot
 * leak scopes, acknowledgements or call logs into each other.
 */
import { RemoteMemoryError, type RemoteMemoryGateway, type RemoteMemoryIdentity } from "../memory/remote/gateway.js"
import type {
	RemoteIngestionState,
	RemoteIngestionStatus,
	RemoteIngestSessionPayload,
	RemoteLookupFactsPayload,
	RemoteLookupFactsResponse,
	RemoteScoredFact,
} from "../memory/remote/protocol.js"

export interface FakeIngestRecord {
	organizationId: string
	ingestionId: string
	sessionId: string
	projectId?: string
	sourceCursor?: string
	turnCount: number
	contentSha256: string
}

export type FakeMethod = "ingest" | "status" | "lookup"

export interface FakeRemoteMemoryGatewayOptions {
	organizationId?: string
	token?: string
	/** Answer this many calls, then fail. */
	failures?: Partial<Record<FakeMethod, Array<Error | undefined>>>
	/** Status a newly accepted ingestion starts in. */
	acceptedState?: RemoteIngestionState
}

export class FakeRemoteMemoryGateway implements RemoteMemoryGateway {
	readonly ingestRecords: FakeIngestRecord[] = []
	readonly lookupRequests: RemoteLookupFactsPayload[] = []
	readonly statusRequests: string[] = []
	private readonly ingestions = new Map<string, RemoteIngestionStatus & { contentSha256: string }>()
	private readonly failures: Partial<Record<FakeMethod, Array<Error | undefined>>>
	private readonly organizationId: string
	private readonly token: string
	private readonly acceptedState: RemoteIngestionState
	private lookupFacts: RemoteScoredFact[] = []
	private identityVersion = 0

	constructor(options: FakeRemoteMemoryGatewayOptions = {}) {
		this.organizationId = options.organizationId ?? "11111111-1111-4111-8111-111111111111"
		this.token = options.token ?? "fake-token"
		this.failures = options.failures ?? {}
		this.acceptedState = options.acceptedState ?? "INGESTION_ACCEPTED"
	}

	async identity(): Promise<RemoteMemoryIdentity> {
		return { organizationId: this.organizationId, token: this.token, source: "oauth" }
	}

	invalidateIdentity(): void {
		this.identityVersion += 1
	}

	identityVersionSeen(): number {
		return this.identityVersion
	}

	async ingestSession(input: RemoteIngestSessionPayload): Promise<void> {
		this.throwScheduled("ingest")
		const existing = this.ingestions.get(input.ingestionId)
		this.ingestRecords.push({
			organizationId: this.organizationId,
			ingestionId: input.ingestionId,
			sessionId: input.sessionId,
			...(input.projectId === undefined ? {} : { projectId: input.projectId }),
			...(input.sourceCursor === undefined ? {} : { sourceCursor: input.sourceCursor }),
			turnCount: input.turns.length,
			contentSha256: input.contentSha256,
		})
		if (existing) {
			// Exact replay is idempotent; a different body under the same id is a conflict.
			if (existing.contentSha256 !== input.contentSha256) {
				throw new RemoteMemoryError("conflict", "ingestion id reused with different content", 409)
			}
			return
		}
		this.ingestions.set(input.ingestionId, {
			ingestionId: input.ingestionId,
			state: this.acceptedState,
			windowsTotal: 0,
			windowsCommitted: 0,
			contentSha256: input.contentSha256,
		})
	}

	async getIngestionStatus(ingestionId: string): Promise<RemoteIngestionStatus> {
		this.throwScheduled("status")
		this.statusRequests.push(ingestionId)
		const status = this.ingestions.get(ingestionId)
		if (!status) throw new RemoteMemoryError("not-found", "unknown ingestion", 404)
		const { contentSha256: _contentSha256, ...visible } = status
		return { ...visible }
	}

	async lookupFactsForPrompt(input: RemoteLookupFactsPayload): Promise<RemoteLookupFactsResponse> {
		this.throwScheduled("lookup")
		this.lookupRequests.push(input)
		return { facts: this.lookupFacts.map((fact) => ({ ...fact, fact: { ...fact.fact } })) }
	}

	// --- test controls -------------------------------------------------------

	setLookupFacts(facts: RemoteScoredFact[]): void {
		this.lookupFacts = facts
	}

	setIngestionState(ingestionId: string, update: Partial<RemoteIngestionStatus>): void {
		const current = this.ingestions.get(ingestionId)
		if (!current) throw new RemoteMemoryError("not-found", "unknown ingestion", 404)
		this.ingestions.set(ingestionId, { ...current, ...update })
	}

	hasIngestion(ingestionId: string): boolean {
		return this.ingestions.has(ingestionId)
	}

	/** Remove client-visible knowledge, simulating a process restart. */
	resetProcess(): void {
		this.ingestions.clear()
		this.ingestRecords.length = 0
		this.lookupRequests.length = 0
		this.statusRequests.length = 0
	}

	private throwScheduled(method: FakeMethod): void {
		const queue = this.failures[method]
		if (!queue || queue.length === 0) return
		const next = queue.shift()
		if (next) throw next
	}
}
