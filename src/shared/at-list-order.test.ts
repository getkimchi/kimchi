import type { AutocompleteItem } from "@earendil-works/pi-tui"
import { describe, expect, it } from "vitest"
import { mergeSessions } from "./at-list-order.js"

const item = (value: string): AutocompleteItem => ({ value, label: value })
const file = item("@internal/migration/")
const otherFile = item("@internal/migration/001_init.sql")
const closed = item("@fix-internal-migration-rollback")
const otherClosed = item("@migration-cleanup")
const live = item("@migration-api")

describe("mergeSessions", () => {
	it("puts sessions before the rest when the active token has no slash", () => {
		const sessions = [live]
		const rest = [file]
		expect(mergeSessions("@migration", sessions, rest)).toEqual([live, file])
		expect(sessions).toEqual([live])
		expect(rest).toEqual([file])
	})

	it("puts files before sessions when the active token has a slash", () => {
		expect(mergeSessions("@migration/", [live], [file])).toEqual([file, live])
	})

	it("inserts live sessions before remembered closed sessions on the second call", () => {
		const rest = mergeSessions("@migration/", [closed], [file])
		expect(mergeSessions("@migration/", [live], rest)).toEqual([file, live, closed])
	})

	it("keeps live before closed when there are no files", () => {
		const rest = mergeSessions("@migration/", [closed], [])
		expect(mergeSessions("@migration/", [live], rest)).toEqual([live, closed])
	})

	it("returns files unchanged when there are no sessions", () => {
		expect(mergeSessions("@migration/", [], [file])).toEqual([file])
	})

	it("recognizes a slash inside a quoted active token", () => {
		expect(mergeSessions('@"my dir/', [live], [file])).toEqual([file, live])
	})

	it("returns an empty list when both inputs are empty", () => {
		expect(mergeSessions("@migration/", [], [])).toEqual([])
	})

	it("preserves file and closed-session order across two composition calls", () => {
		const rest = mergeSessions("@migration/", [closed, otherClosed], [file, otherFile])
		expect(mergeSessions("@migration/", [live], rest)).toEqual([file, otherFile, live, closed, otherClosed])
	})

	it("does not treat description text as a session marker", () => {
		const fileWithClosedDescription = { ...file, description: "closed" }
		expect(mergeSessions("@migration/", [live], [fileWithClosedDescription])).toEqual([fileWithClosedDescription, live])
	})
})
