import type { Detail, FactoryCatalog, RuntimeConfig } from "../factories/client.js"

export function factoryRuns(now = new Date()): Detail[] {
	const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000).toISOString()
	const work = ["outline", "build", "verify", "sign-off", "publish"]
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
			return { stage: name, state }
		})
		return {
			id: `0000000${n}-0000-4000-8000-00000000000${n}`,
			task: `TASK-${n}`,
			title,
			flow: "ship",
			stage,
			status,
			status_enum: `FACTORY_RUN_STATUS_${status.toUpperCase().replaceAll("-", "_")}`,
			update_time: ago(minutes),
			work_stages: work,
			stage_progress: progress,
			attempts: progress.filter((p) => visited.includes(p.stage)).map((p) => ({ ...p, attempt: 1 })),
			history: [{ sentence: "Run admitted.", occur_time: ago(minutes + 4) }],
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
	failed.attempts?.pop()
	failed.attempts?.push({
		visit_count: 2,
		stage: "verify",
		state: "failed",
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
		sentence: "Request merged.",
		stage: "publish",
		occur_time: ago(61),
		head_sha: "9922aabb554433221100",
	})
	const running = run(3, "Build the navigation index", "build", "running", 0)
	const queued = run(6, "Prepare the sample report", "", "queued", 2)
	return [waiting, restarted, ended, failed, parent, running, queued, succeeded]
}

export function coordinationFactoryRuns(now = new Date()): Detail[] {
	const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000).toISOString()
	const coordinator: Detail = {
		id: "00000010-0000-4000-8000-000000000010",
		task: "ENG-42",
		title: "Coordinate multi-repo schema update",
		flow: "triage",
		stage: "",
		status: "running",
		status_enum: "FACTORY_RUN_STATUS_RUNNING",
		update_time: ago(2),
		factory_alias: "platform",
		coordinator_role: "org-coordinator",
		tracker: "linear",
		ticket_url: "https://linear.app/testorg/issue/ENG-42",
		need: "",
		allowed_actions: [],
		child_runs: [
			{
				id: "00000011-0000-4000-8000-000000000011",
				task: "ENG-42",
				flow: "ship",
				stage: "verify",
				status: "waiting",
				status_enum: "FACTORY_RUN_STATUS_WAITING",
				parent_run_id: "00000010-0000-4000-8000-000000000010",
				parent_factory_alias: "platform",
				repository: "api",
				attention: {
					action: "answer",
					reason: "api asked to add web-app.",
					run_id: "00000011-0000-4000-8000-000000000011",
				},
			},
			{
				id: "00000012-0000-4000-8000-000000000012",
				task: "ENG-42",
				flow: "ship",
				stage: "implement",
				status: "running",
				status_enum: "FACTORY_RUN_STATUS_RUNNING",
				parent_run_id: "00000010-0000-4000-8000-000000000010",
				parent_factory_alias: "platform",
				repository: "worker",
			},
		],
		requests: [
			{
				id: "00000099-0000-4000-8000-000000000099",
				requesting_run_id: "00000011-0000-4000-8000-000000000011",
				repository: "web-app",
				operation: "add",
				reason: "Shared UI schema types live in web-app.",
				request_time: ago(15),
				allowed_responses: ["approve", "decline"],
			},
		],
		coordination_events: [
			{
				sequence: "1",
				occur_time: ago(18),
				actor: "coordinator",
				kind: "route-ticket",
				mentions: ["api", "worker"],
				summary: "Dispatched api and worker flows.",
			},
			{
				sequence: "2",
				occur_time: ago(15),
				actor: "api",
				kind: "request-repo",
				mentions: ["web-app"],
				summary: "Needs shared UI schema in web-app.",
			},
		],
	}
	const childFlow: Detail = {
		id: "00000011-0000-4000-8000-000000000011",
		task: "ENG-42",
		title: "Coordinate multi-repo schema update",
		flow: "ship",
		stage: "verify",
		status: "waiting",
		status_enum: "FACTORY_RUN_STATUS_WAITING",
		update_time: ago(2),
		factory_alias: "platform",
		parent_run_id: coordinator.id,
		parent_factory_alias: "platform",
		coordinator_role: "flow-run",
		repository: "api",
		tracker: "linear",
		ticket_url: "https://linear.app/testorg/issue/ENG-42",
		retries_remaining: 2,
		supervisor: { mode: "watching", status: "Waiting for repo request decision.", checks_remaining: 3 },
		pull_request: {
			uri: "https://example.test/requests/42",
			number: 42,
			repository: "api",
			state: "open",
			checks: { state: "passed", passed: 4, total: 4 },
		},
		attention: { action: "answer", reason: "Approve or decline adding web-app." },
		requests: coordinator.requests,
		coordination_events: coordinator.coordination_events,
		need: "Approve or decline adding web-app.",
		allowed_actions: [],
	}
	return [coordinator, childFlow]
}

export function factoryCatalogFixture(now = new Date()): FactoryCatalog {
	const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000).toISOString()
	return {
		available: true,
		revision: "rev-catalog-1",
		stale: false,
		factories: [
			{
				alias: "platform",
				name: "Platform Delivery",
				description: "Multi-repo triage and implementation flows.",
				sources: ["Linear ENG", "Jira TASK"],
				repositories: ["api", "web-app", "worker"],
				pipelines: ["ship", "hotfix"],
				counts: { needs_attention: 1, running: 2, waiting: 1, done: 9 },
				latest_activity_time: ago(2),
			},
		],
	}
}

export function runtimeConfigFixture(): RuntimeConfig {
	return {
		available: true,
		revision: "3",
		repository_scope: "organization",
		coordinator_model: "default-coordinator",
		watchdog_model: "default-watchdog",
		write_to_tickets: true,
		ticket_writes_permitted: true,
		tracker_credentials_configured: true,
		documentation_sources: [{ id: "doc-1", name: "Engineering Docs" }],
	}
}
