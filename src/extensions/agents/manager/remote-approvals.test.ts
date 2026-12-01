import type { RequestPermissionRequest } from "@agentclientprotocol/sdk/unstable"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
	type ParentSurface,
	registerParentSurface,
	unregisterParentSurface,
} from "../../permissions/parent-surface-registry.js"
import type { EscalatedCallReport } from "../../permissions/prompter.js"
import type { ApprovalOutcome } from "../../permissions/prompts.js"
import { remoteApprovals } from "./remote-approvals.js"

const PARENT = "parent-session-1"
const RUN = { parentSessionId: PARENT, id: "ws-1:acp-one", cwd: "/home/sandbox/acp-one" }
const signal = new AbortController().signal
const params = (toolCallId = "kt.bash.3", options = ["allow_always", "allow_once", "reject_always", "reject_once"]) =>
	({
		sessionId: "remote-acp",
		toolCall: { toolCallId, title: "git push", kind: "execute", rawInput: { command: "git push" } },
		options: options.map((kind) => ({ optionId: kind, name: kind, kind })),
	}) as RequestPermissionRequest
const selected = (optionId: string) => ({ outcome: { outcome: "selected", optionId } })
const cancelled = { outcome: { outcome: "cancelled" } }

/** A parent surface that answers in turn and records where each call stands. */
function parentAnswering(...outcomes: Array<ApprovalOutcome | Error>) {
	const requestPermission = vi.fn<NonNullable<ParentSurface["requestPermission"]>>()
	for (const outcome of outcomes)
		if (outcome instanceof Error) requestPermission.mockRejectedValueOnce(outcome)
		else requestPermission.mockResolvedValueOnce(outcome)
	const reports: EscalatedCallReport[] = []
	registerParentSurface(PARENT, { notify: vi.fn(), requestPermission, reportEscalatedCall: (r) => reports.push(r) })
	return { requestPermission, reports }
}

afterEach(() => {
	unregisterParentSurface(PARENT)
})

describe("remoteApprovals", () => {
	it("asks the parent as a remote worker, with the run's identity and sandbox folder, never to be sent on", async () => {
		const { requestPermission } = parentAnswering({ kind: "allow-once" })
		await remoteApprovals(RUN).onPermissionRequest?.(params(), signal)
		expect(requestPermission).toHaveBeenCalledWith({
			toolCallId: "kt.bash.3",
			toolName: "bash",
			input: { command: "git push" },
			choices: [
				{ kind: "allow-once", label: "Yes — just this call" },
				{ kind: "deny", label: "No" },
			],
			signal,
			origin: { persona: "remote worker", agentId: "ws-1:acp-one" },
			cwd: "/home/sandbox/acp-one",
			remote: true,
		})
	})

	it("sends back only a yes or a no, and cancels anything else", async () => {
		parentAnswering(
			{ kind: "allow-once" },
			{ kind: "allowed-elsewhere" },
			{ kind: "deny-with-feedback", feedback: "not yet" },
			{ kind: "denied-elsewhere", reason: "not before the review" },
			{ kind: "aborted" },
			{ kind: "denied-by-client" },
			new Error("timed out"),
			{ kind: "allow-once" },
		)
		const ask = remoteApprovals(RUN).onPermissionRequest
		if (!ask) throw new Error("no permission callback")
		const answers = []
		for (let i = 0; i < 7; i++) answers.push(await ask(params(), signal))
		// A yes the remote cannot take as offered is no yes.
		answers.push(await ask(params("kt.bash.3", ["allow_always", "reject_once"]), signal))
		expect(answers).toEqual([
			selected("allow_once"),
			selected("allow_once"),
			selected("reject_once"),
			selected("reject_once"),
			cancelled,
			cancelled,
			cancelled,
			cancelled,
		])
	})

	it("refuses every request without a parent session, and cancels while the parent has no surface", async () => {
		expect(remoteApprovals({ ...RUN, parentSessionId: undefined }).onPermissionRequest).toBeUndefined()
		expect(await remoteApprovals(RUN).onPermissionRequest?.(params(), signal)).toEqual(cancelled)
	})

	// A parent that keeps a card per call (ACP) must see the call end, or the card stays open.
	describe("tells the parent where an asked-about call stands", () => {
		const statuses = (reports: EscalatedCallReport[]) => reports.map((r) => [r.toolCallId, r.status])

		it("running once allowed, then as the run's tool activity ends it", async () => {
			const { reports } = parentAnswering({ kind: "allow-once" }, { kind: "allow-once" })
			const approvals = remoteApprovals(RUN)
			await approvals.onPermissionRequest?.(params("kt.bash.1"), signal)
			await approvals.onPermissionRequest?.(params("kt.write.2"), signal)
			approvals.onToolActivity({ toolName: "bash", toolCallId: "kt.bash.1", status: "in_progress" })
			approvals.onToolActivity({ toolName: "bash", toolCallId: "kt.bash.1", status: "completed" })
			approvals.onToolActivity({ toolName: "write", toolCallId: "kt.write.2", status: "failed" })
			// A call never asked about, and one that already ended, change nothing.
			approvals.onToolActivity({ toolName: "read", toolCallId: "kt.read.9", status: "completed" })
			approvals.onToolActivity({ toolName: "bash", toolCallId: "kt.bash.1", status: "failed" })
			expect(statuses(reports)).toEqual([
				["kt.bash.1", "running"],
				["kt.write.2", "running"],
				["kt.bash.1", "completed"],
				["kt.write.2", "failed"],
			])
			expect(new Set(reports.map((r) => r.agentId))).toEqual(new Set(["ws-1:acp-one"]))
		})

		it("failed when refused, cancelled or dropped", async () => {
			const { reports } = parentAnswering({ kind: "deny" }, { kind: "aborted" }, new Error("timed out"))
			const approvals = remoteApprovals(RUN)
			for (const id of ["kt.bash.1", "kt.bash.2", "kt.bash.3"])
				await approvals.onPermissionRequest?.(params(id), signal)
			expect(statuses(reports)).toEqual([
				["kt.bash.1", "failed"],
				["kt.bash.2", "failed"],
				["kt.bash.3", "failed"],
			])
		})

		it("failed when the run ends before an allowed call does", async () => {
			const { reports } = parentAnswering({ kind: "allow-once" })
			const approvals = remoteApprovals(RUN)
			await approvals.onPermissionRequest?.(params("kt.bash.1"), signal)
			approvals.close()
			approvals.close()
			expect(statuses(reports)).toEqual([
				["kt.bash.1", "running"],
				["kt.bash.1", "failed"],
			])
		})
	})
})
