import { stripVTControlCharacters } from "node:util"
import { visibleWidth } from "@earendil-works/pi-tui"
import { expect, it } from "vitest"
import {
	coordinationFactoryRuns,
	factoryCatalogFixture,
	factoryRuns,
	runtimeConfigFixture,
} from "../__mocks__/factory-runs.js"
import { testTheme } from "../__mocks__/theme.js"
import type { Detail } from "./client.js"
import { catalogView, checkLines, confirmation, coordinationLines, historyLines, offered } from "./views.js"

it("shows the reviewed stage once and keeps wrapped check links indented", () => {
	const [run] = factoryRuns()
	const uri = "https://example.test/quality/1234567890123456789"
	const detail = {
		...run,
		pending_approval: {
			id: "review",
			stage: run.stage,
			head_sha: "abcdf012345678",
			checks: { complete: true, items: [{ name: "types", state: "passed", uri }] },
		},
	}
	const [name, ...link] = checkLines(testTheme, detail, 23).map(stripVTControlCharacters)
	expect(name).toBe("types · passed")
	expect(link.length).toBeGreaterThan(1)
	expect(link.every((l) => l.startsWith("  "))).toBe(true)
	expect(link.map((l) => l.trim()).join("")).toBe(uri)
	const result = confirmation(testTheme, detail, "approve", "", undefined, 70, 40, (lines) => ({ lines, atEnd: true }))
	expect(result.visible).toBe(true)
	const screen = result.lines.map(stripVTControlCharacters)
	expect(screen.filter((l) => l.includes(detail.stage))).toEqual([
		`Stage  ${detail.stage}     Status  ● needs approval`,
	])
	expect(screen).toContain("Commit  abcdf012   ·   1 passed")
})

it("attributes history stop explanations neutrally for system failures and to Author for human stops", () => {
	const [run] = factoryRuns()
	const lines = historyLines({
		...run,
		history: [
			{
				sentence: "Run finished. Stage failed.",
				stop: {
					stage: "verify",
					result_enum: "FACTORY_STOP_RESULT_STAGE_FAILED",
					reason: "Stage failed.",
					explanation: "exit code 2: push failed",
				},
			},
			{
				sentence: "Run finished. Declined by a person.",
				stop: {
					stage: "review",
					result_enum: "FACTORY_STOP_RESULT_DECLINED_BY_A_PERSON",
					reason: "Declined by a person.",
					explanation: "Split this change.",
				},
			},
		],
	})
	expect(lines).toContain("Detail  exit code 2: push failed")
	expect(lines).not.toContain("Author  “exit code 2: push failed”")
	expect(lines).toContain("Author  “Split this change.”")
})

it("respects allowed_responses for coordination requests and formats confirmation, board and catalog", () => {
	const [, child] = coordinationFactoryRuns()
	const req = child.requests?.[0]
	if (!req) throw new Error("expected request")
	const declineOnly = {
		...child,
		requests: [{ ...req, allowed_responses: ["decline" as const] }],
	}
	expect(offered(declineOnly).map((o) => o.action)).toEqual(["decline"])
	const confirm = confirmation(testTheme, declineOnly, offered(declineOnly)[0], "", undefined, 74, 40, (lines) => ({
		lines,
		atEnd: true,
	}))
	expect(confirm.visible).toBe(true)
	const confirmText = confirm.lines.map(stripVTControlCharacters).join("\n")
	expect(confirmText).toContain("Decline repo web-app?")
	expect(confirmText).toContain("Edit optional note")
	const board = coordinationLines(child)
	expect(board[0]).toContain("api  ·  request repo  ·  Needs shared UI schema in web-app.")
	const catalog = catalogView(
		testTheme,
		76,
		30,
		{ catalog: factoryCatalogFixture(), config: runtimeConfigFixture(), selected: 0, loading: "", problem: "" },
		(lines) => lines,
	).map(stripVTControlCharacters)
	expect(catalog.every((l) => visibleWidth(l) <= 76)).toBe(true)
	expect(catalog.join("\n")).toContain("Linear ENG, Jira TASK")
	expect(catalog.join("\n")).toContain("scope: organization")
	const unavailable = catalogView(
		testTheme,
		76,
		30,
		{ catalog: { available: false, factories: [] }, selected: 0, loading: "", problem: "" },
		(lines) => lines,
	).map(stripVTControlCharacters)
	expect(unavailable.join("\n")).toContain("unavailable on this server")
})

it("identifies the asking child flow rather than triage when confirming from a coordinator", () => {
	const [coordinator, child] = coordinationFactoryRuns()
	const req = coordinator.requests?.[0]
	if (!req) throw new Error("expected request")
	const moveReq = { ...req, operation: "move" }
	const screen = confirmation(
		testTheme,
		coordinator,
		{ kind: "coordination", action: "approve", request: moveReq },
		"",
		undefined,
		74,
		40,
		(lines) => ({ lines, atEnd: true }),
	).lines.map(stripVTControlCharacters)
	const joined = screen.join("\n")
	expect(joined).toContain("Asking flow  api")
	expect(joined).toContain(`Run  ${child.id.slice(0, 8)}`)
	expect(joined).toContain("Stage  verify")
	expect(joined).toContain("Work moves to web-app. api stops.")
	expect(joined).not.toContain("triage")

	// When child_runs is omitted, resolve via runs list or short ID instead of triage.
	const withoutChildren = { ...coordinator, child_runs: undefined }
	const fromRuns = confirmation(
		testTheme,
		withoutChildren,
		{ kind: "coordination", action: "decline", request: moveReq },
		"",
		undefined,
		74,
		40,
		(lines) => ({ lines, atEnd: true }),
		[child],
	).lines.map(stripVTControlCharacters)
	expect(fromRuns.join("\n")).toContain("api continues at verify with your note.")
	expect(fromRuns.join("\n")).not.toContain("triage")
})

it("offers continue first for a stopped run, then start over, with the stages only when several are allowed", () => {
	const [run] = factoryRuns()
	const stopped = { ...run, pending_approval: undefined, successor_run_id: undefined }
	const labels = (allowed_actions: Detail["allowed_actions"]) =>
		offered({ ...stopped, allowed_actions }).map((o) => (o.kind === "run" ? [o.action, o.next_stage, o.stages] : []))
	expect(labels([{ action: "restart" }, { action: "continue", next_stage: "verify", stages: ["verify"] }])).toEqual([
		["continue", "verify", ["verify"]],
		["restart", undefined, undefined],
	])
	expect(labels([{ action: "restart" }])).toEqual([["restart", undefined, undefined]])
	expect(
		offered({ ...stopped, successor_run_id: "next", allowed_actions: [{ action: "continue", next_stage: "verify" }] }),
	).toEqual([])
})

it("asks in plain words where the new run starts and marks the chosen stage", () => {
	const [run] = factoryRuns()
	const detail = { ...run, pending_approval: undefined }
	const offer = {
		kind: "run" as const,
		action: "continue" as const,
		next_stage: "build",
		stages: ["verify", "build", "plan"],
	}
	const screen = confirmation(testTheme, detail, offer, "", undefined, 70, 40, (lines) => ({ lines, atEnd: true }))
		.lines.map(stripVTControlCharacters)
		.join("\n")
	expect(screen).toContain("Start a new run at build, keeping the work done so far?")
	expect(screen).toContain("› build")
	expect(screen).toContain("  verify")
	expect(screen).toContain("↑/↓  Choose stage")
	const single = confirmation(testTheme, detail, { ...offer, stages: ["build"] }, "", undefined, 70, 40, (lines) => ({
		lines,
		atEnd: true,
	}))
		.lines.map(stripVTControlCharacters)
		.join("\n")
	expect(single).not.toContain("Choose stage")
})

it("offers no coordination answer for an operation it cannot describe, and shows why a catalog is stale", () => {
	const [, child] = coordinationFactoryRuns()
	const req = child.requests?.[0]
	if (!req) throw new Error("expected request")
	expect(offered({ ...child, requests: [{ ...req, operation: "remove" }] })).toEqual([])
	expect(offered({ ...child, requests: [{ ...req, operation: "move" }] }).length).toBeGreaterThan(0)
	const text = catalogView(
		testTheme,
		76,
		30,
		{
			catalog: { available: true, stale: true, last_error: "Snapshot sync failed", factories: [] },
			selected: 0,
			loading: "",
			problem: "",
		},
		(lines) => lines,
	)
		.map(stripVTControlCharacters)
		.join("\n")
	expect(text).toContain("Catalog stale: Snapshot sync failed")
})
