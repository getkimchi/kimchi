import { describe, expect, it } from "vitest"
import { ctrlXTarget } from "./ctrl-x-target.js"
import type { AgentRecord } from "./personas/types.js"

type Fields = Pick<AgentRecord, "id" | "status" | "isBackground" | "visibility">

const agent = (fields: Partial<Fields> & Pick<Fields, "id">): Fields => ({
	status: "running",
	isBackground: true,
	visibility: "user",
	...fields,
})

describe("ctrlXTarget", () => {
	it("picks the first running background agent, which is the newest in listAgents order", () => {
		expect(ctrlXTarget([agent({ id: "new" }), agent({ id: "old" })])?.id).toBe("new")
	})

	it("skips system agents such as the Ferment grader", () => {
		expect(ctrlXTarget([agent({ id: "grader", visibility: "system" }), agent({ id: "user" })])?.id).toBe("user")
	})

	it("counts a reconnecting remote agent, so a wedged reconnect can be stopped", () => {
		expect(ctrlXTarget([agent({ id: "remote", status: "reconnecting" })])?.id).toBe("remote")
	})

	it("skips foreground agents", () => {
		expect(ctrlXTarget([agent({ id: "fg", isBackground: false }), agent({ id: "bg" })])?.id).toBe("bg")
	})

	it("skips queued and finished agents", () => {
		const agents = [agent({ id: "q", status: "queued" }), agent({ id: "done", status: "completed" })]
		expect(ctrlXTarget(agents)).toBeUndefined()
	})

	it("returns undefined when nothing runs", () => {
		expect(ctrlXTarget([])).toBeUndefined()
	})
})
