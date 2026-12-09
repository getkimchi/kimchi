import type { SessionEntry } from "@earendil-works/pi-coding-agent"
import { describe, expect, it, vi } from "vitest"
import { utf8Length } from "../capture-spans.js"
import { RemoteCapture } from "./capture.js"
import type { RemoteIngestSessionPayload, RemoteSessionTurn } from "./protocol.js"

function entry(role: "user" | "assistant", content: string): SessionEntry {
	return { type: "message", message: { role, content } } as unknown as SessionEntry
}

function sink() {
	const jobs: Array<{ ingestionId: string; request: RemoteIngestSessionPayload }> = []
	let accept = true
	return {
		jobs,
		sink: {
			enqueue(job: { ingestionId: string; request: RemoteIngestSessionPayload }) {
				if (!accept) return false
				jobs.push(job)
				return true
			},
		},
		setAccept(value: boolean) {
			accept = value
		},
	}
}

const identityRedactor = async (text: string) => text

function capture(redact = identityRedactor, scope = "personal", projectId?: string) {
	const rig = sink()
	const instance = new RemoteCapture({
		sessionId: "sess-1",
		scope,
		...(projectId === undefined ? {} : { projectId }),
		scheduler: rig.sink,
		redact,
		increment: 2,
	})
	return { instance, ...rig }
}

describe("RemoteCapture activation", () => {
	it("never ingests pre-activation or loaded history", async () => {
		const { instance, jobs } = capture()
		const history = [entry("user", "old one"), entry("assistant", "old two")]
		instance.activate(history)
		await expect(instance.capture(history)).resolves.toBe("idle")
		await expect(instance.capture([...history, entry("user", "new")], { force: true })).resolves.toBe("queued")
		expect(jobs).toHaveLength(1)
		expect((jobs[0]?.request.turns as RemoteSessionTurn[]).map((turn) => turn.text)).toEqual(["new"])
	})

	it("does nothing before activation instead of uploading the session", async () => {
		const { instance, jobs } = capture()
		await expect(instance.capture([entry("user", "pre")], { force: true })).resolves.toBe("inactive")
		expect(jobs).toHaveLength(0)
	})

	it("waits for the increment unless forced at shutdown", async () => {
		const { instance, jobs } = capture()
		instance.activate([])
		const entries = [entry("user", "one")]
		await expect(instance.capture(entries)).resolves.toBe("idle")
		await expect(instance.capture(entries, { force: true })).resolves.toBe("queued")
		expect(jobs).toHaveLength(1)
	})

	it("does not re-upload a handed-off span after a compaction re-projection", async () => {
		const { instance, jobs } = capture()
		instance.activate([])
		const first = [entry("user", "a"), entry("user", "b")]
		await expect(instance.capture(first)).resolves.toBe("queued")
		// Compaction rebuilds the projection; the same messages reappear.
		instance.rebase([])
		await expect(instance.capture(first, { force: true })).resolves.toBe("idle")
		expect(jobs).toHaveLength(1)
	})

	it("captures text that genuinely repeats later instead of treating it as replay", async () => {
		const { instance, jobs } = capture()
		instance.activate([])
		const first = [entry("user", "q1"), entry("user", "yes")]
		await expect(instance.capture(first)).resolves.toBe("queued")
		// A later answer reuses the word "yes" at a new position; it is a new
		// message, not a re-projection of the one already handed off.
		const grown = [...first, entry("assistant", "done"), entry("user", "yes")]
		await expect(instance.capture(grown, { force: true })).resolves.toBe("queued")
		expect(jobs).toHaveLength(2)
		expect((jobs[1]?.request.turns as RemoteSessionTurn[]).map((turn) => turn.text)).toEqual(["done", "yes"])
	})
})

describe("RemoteCapture scoping and redaction", () => {
	it("carries the project id only for a project scope", async () => {
		const project = capture(identityRedactor, "castai/kimchi", "castai/kimchi")
		project.instance.activate([])
		await project.instance.capture([entry("user", "hi")], { force: true })
		expect(project.jobs[0]?.request.projectId).toBe("castai/kimchi")

		const personal = capture()
		personal.instance.activate([])
		await personal.instance.capture([entry("user", "hi")], { force: true })
		expect("projectId" in (personal.jobs[0]?.request ?? {})).toBe(false)
	})

	it("redacts before the scheduler ever sees a payload", async () => {
		const redact = vi.fn(async (text: string) => text.replace("secret", "[REDACTED]"))
		const { instance, jobs } = capture(redact)
		instance.activate([])
		await instance.capture([entry("user", "my secret token")], { force: true })
		expect(redact).toHaveBeenCalledWith("my secret token")
		expect(JSON.stringify(jobs[0]?.request)).not.toContain("secret")
		expect(JSON.stringify(jobs[0]?.request)).toContain("[REDACTED]")
	})

	it("fails closed when the scanner throws and keeps the span recoverable", async () => {
		const redact = vi.fn(async () => {
			throw new Error("scanner unavailable")
		})
		const { instance, jobs } = capture(redact)
		instance.activate([])
		await expect(instance.capture([entry("user", "sensitive")], { force: true })).rejects.toThrow("scanner unavailable")
		expect(jobs).toHaveLength(0)
		// The watermark did not advance, so a later attempt can retry the span.
		await expect(instance.capture([entry("user", "sensitive")], { force: true })).rejects.toThrow()
	})

	it("bounds an oversized turn to the server's byte limit", async () => {
		const { instance, jobs } = capture()
		instance.activate([])
		await instance.capture([entry("user", "x".repeat(40_000))], { force: true })
		const text = jobs[0]?.request.turns[0]?.text ?? ""
		expect(utf8Length(text)).toBeLessThanOrEqual(32_768)
		expect(text).toContain("…[elided]…")
	})
})

describe("RemoteCapture request identity", () => {
	it("produces a deterministic ingestion id and frozen content hash", async () => {
		const one = capture()
		one.instance.activate([])
		await one.instance.capture([entry("user", "same text")], { force: true })
		const two = capture()
		two.instance.activate([])
		await two.instance.capture([entry("user", "same text")], { force: true })
		expect(one.jobs[0]?.ingestionId).toBe(two.jobs[0]?.ingestionId)
		expect(one.jobs[0]?.request.contentSha256).toBe(two.jobs[0]?.request.contentSha256)
		expect(one.jobs[0]?.request.contentSha256).toMatch(/^[0-9a-f]{64}$/)
	})

	it("never carries a caller-supplied organization", async () => {
		const { instance, jobs } = capture()
		instance.activate([])
		await instance.capture([entry("user", "hi")], { force: true })
		expect("organizationId" in (jobs[0]?.request ?? {})).toBe(false)
	})

	it("returns deferred without consuming the span when the queue is full", async () => {
		const { instance, setAccept, jobs } = capture()
		instance.activate([])
		setAccept(false)
		await expect(instance.capture([entry("user", "one")], { force: true })).resolves.toBe("deferred")
		setAccept(true)
		await expect(instance.capture([entry("user", "one")], { force: true })).resolves.toBe("queued")
		expect(jobs).toHaveLength(1)
	})
})
