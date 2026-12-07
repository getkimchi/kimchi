import type { Detail } from "../factories/client.js"

export function factoryRuns(now = new Date()): Detail[] {
	const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000).toISOString()
	const work = ["outline", "build", "verify", "Team_PR-watch", "publish"]
	const stages = [...work, "handoff", "delivered", "halt"]
	const run = (
		n: number,
		title: string,
		stage: string,
		status: string,
		minutes: number,
		lastWork = stage,
		currentState = status,
	): Detail => {
		const visited = work.slice(0, work.indexOf(lastWork) + 1)
		const progress = stages.map((name) => {
			const state = name === stage ? currentState : visited.includes(name) ? "done" : "not-reached"
			return { stage: name, state, state_enum: `FACTORY_STAGE_STATE_${state.toUpperCase().replaceAll("-", "_")}` }
		})
		return {
			id: `0000000${n}-0000-4000-8000-00000000000${n}`,
			task: `TASK-${n}`,
			title,
			factory: "testOrg",
			flow: "ship",
			stage,
			status,
			status_enum: `FACTORY_RUN_STATUS_${status.toUpperCase().replaceAll("-", "_")}`,
			update_time: ago(minutes),
			work_stages: work,
			stage_progress: progress,
			attempts: progress.filter((p) => visited.includes(p.stage)).map((p) => ({ ...p, attempt: 1 })),
			history: [{ kind: "admitted", sentence: "Run admitted.", occur_time: ago(minutes + 4) }],
			need: "",
			allowed_actions: [],
		}
	}
	const waiting = run(7, "Tighten the release checklist", work[3], "waiting-for-approval", 3)
	waiting.pending_approval = {
		id: "test-visit",
		stage: waiting.stage,
		merge_request_uri: "https://example.test/requests/7",
		head_sha: "a1b2c3d4850ae9ade937ef332c857515944250fc",
		checks: { complete: true, items: ["unit tests", "types", "lint"].map((name) => ({ name, state: "passed" })) },
	}
	waiting.allowed_actions = [{ action: "approve" }, { action: "decline", next_stage: "revise" }]
	waiting.history?.unshift({
		kind: "approval-requested",
		sentence: "Approval requested.",
		stage: waiting.stage,
		occur_time: ago(3),
	})
	const failed = run(5, "Check the new export format", "verify", "failed", 21)
	failed.stop = {
		stage: "verify",
		attempt: 2,
		result_enum: "FACTORY_STOP_RESULT_STAGE_RAN_OUT_OF_TRIES",
		reason: "Stage ran out of tries.",
		explanation: "The export still lacks a header.",
	}
	failed.visit_count = 4
	failed.attempts?.pop()
	failed.attempts?.push({
		visit_count: 2,
		visit_index: 4,
		stage: "verify",
		state: "failed",
		state_enum: "FACTORY_STAGE_STATE_FAILED",
		attempt: 2,
	})
	failed.allowed_actions = [{ action: "restart" }]
	const parent = run(4, "Refresh the sample palette", "", "failed", 26)
	parent.stop = { stage: "", reason: "Run could not start." }
	const restarted = run(8, parent.title ?? "", work[3], "waiting-for-approval", 9)
	parent.successor_run_id = restarted.id
	restarted.task = parent.task
	restarted.restart_of_run_id = parent.id
	restarted.pending_approval = {
		...waiting.pending_approval,
		id: "another-visit",
		merge_request_uri: "https://example.test/requests/8",
		checks: {
			complete: true,
			items: [
				{ name: "types", state: "passed" },
				{ name: "export schema", state: "failed" },
			],
		},
	}
	restarted.allowed_actions = waiting.allowed_actions
	const ended = run(2, "Update the approval checklist", "handoff", "needs-human", 16, work[3])
	ended.stop = {
		stage: work[3],
		attempt: 1,
		result_enum: "FACTORY_STOP_RESULT_DECLINED_BY_A_PERSON",
		reason: "Declined by a person.",
		explanation: "Please include the migration step.",
	}
	ended.allowed_actions = [{ action: "restart" }]
	const succeeded = run(1, "Publish the example release", "delivered", "succeeded", 61, "publish", "done")
	succeeded.stop = { stage: "publish", reason: "Flow completed." }
	succeeded.request_uri = "https://example.test/requests/1"
	succeeded.head_sha = "9922aabb554433221100"
	succeeded.history?.unshift({
		kind: "merged",
		sentence: "Request merged.",
		stage: "publish",
		occur_time: ago(61),
		head_sha: "9922aabb554433221100",
		pull_request: { uri: "https://example.test/requests/1" },
	})
	const running = run(3, "Build the navigation index", "build", "running", 0)
	const queued = run(6, "Prepare the sample report", "", "queued", 2)
	return [waiting, restarted, ended, failed, parent, running, queued, succeeded]
}
