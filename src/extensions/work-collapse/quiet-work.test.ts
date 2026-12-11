import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { resetOrgPolicyForTests } from "../../org-policy.js"
import { setOrgPolicyForTests } from "../../org-policy.test-utils.js"
import { getResourceDefinition } from "../../resources/definitions.js"
import { setResourceOverride } from "../../resources/store.js"
import { resetToolGroupingSessionState } from "../tool-grouping.js"
import {
	invalidateQuietWorkCache,
	isQuietWorkActive,
	isQuietWorkEnabled,
	setQuietWorkOverrideForTest,
} from "./quiet-work.js"
import { QUIET_WORK_RESOURCE_ID } from "./quiet-work-resource.js"

const state = vi.hoisted(() => ({ mode: "tools" as "all" | "tools" | "off", resourceReads: 0 }))

import type * as Mode from "./mode.js"

vi.mock("./mode.js", async (importOriginal) => ({
	...(await importOriginal<typeof Mode>()),
	getCollapseWorkMode: () => state.mode,
}))

import type * as ResourceStore from "../../resources/store.js"

vi.mock("../../resources/store.js", async (importOriginal) => {
	const original = await importOriginal<typeof ResourceStore>()
	return {
		...original,
		isResourceEnabled: (...args: Parameters<typeof original.isResourceEnabled>) => {
			state.resourceReads += 1
			return original.isResourceEnabled(...args)
		},
	}
})

let agentDir: string
const previousAgentDir = process.env.KIMCHI_CODING_AGENT_DIR

function writeResources(resources: Record<string, boolean>): void {
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ resources }))
	invalidateQuietWorkCache()
}

beforeEach(() => {
	agentDir = mkdtempSync(join(tmpdir(), "kimchi-quiet-work-"))
	process.env.KIMCHI_CODING_AGENT_DIR = agentDir
	state.mode = "tools"
	state.resourceReads = 0
	invalidateQuietWorkCache()
})

afterEach(() => {
	vi.useRealTimers()
	resetOrgPolicyForTests()
	invalidateQuietWorkCache()
	rmSync(agentDir, { recursive: true, force: true })
	if (previousAgentDir === undefined) delete process.env.KIMCHI_CODING_AGENT_DIR
	else process.env.KIMCHI_CODING_AGENT_DIR = previousAgentDir
})

describe("isQuietWorkActive", () => {
	it("applies a resource override at once, without waiting for the cache to expire", () => {
		vi.useFakeTimers()
		expect(isQuietWorkEnabled()).toBe(true)
		setResourceOverride(QUIET_WORK_RESOURCE_ID, false)
		expect(isQuietWorkEnabled()).toBe(false)
		setResourceOverride(QUIET_WORK_RESOURCE_ID, true)
		expect(isQuietWorkEnabled()).toBe(true)
	})

	it("keeps its cached answer when another resource changes", () => {
		vi.useFakeTimers()
		isQuietWorkEnabled()
		const reads = state.resourceReads
		setResourceOverride("extensions.memory", true)
		isQuietWorkEnabled()
		expect(state.resourceReads).toBe(reads)
	})

	it("is active by default when collapse work is tools", () => {
		expect(isQuietWorkActive()).toBe(true)
	})

	it("is active by default when collapse work is all", () => {
		state.mode = "all"
		expect(isQuietWorkActive()).toBe(true)
	})

	it("is never active when collapse work is off", () => {
		state.mode = "off"
		writeResources({ [QUIET_WORK_RESOURCE_ID]: true })
		expect(isQuietWorkActive()).toBe(false)
	})

	it("is off when settings.json turns the resource off", () => {
		writeResources({ [QUIET_WORK_RESOURCE_ID]: false })
		expect(isQuietWorkEnabled()).toBe(false)
		expect(isQuietWorkActive()).toBe(false)
	})

	it("org FORCE_OFF beats a local true", async () => {
		writeResources({ [QUIET_WORK_RESOURCE_ID]: true })
		await setOrgPolicyForTests({ resources: { [QUIET_WORK_RESOURCE_ID]: "FORCE_OFF" } })
		invalidateQuietWorkCache()
		expect(isQuietWorkActive()).toBe(false)
	})

	it("org FORCE_ON beats a local false", async () => {
		writeResources({ [QUIET_WORK_RESOURCE_ID]: false })
		await setOrgPolicyForTests({ resources: { [QUIET_WORK_RESOURCE_ID]: "FORCE_ON" } })
		invalidateQuietWorkCache()
		expect(isQuietWorkActive()).toBe(true)
	})

	it("org OFF is a soft default a local true overrides", async () => {
		await setOrgPolicyForTests({ resources: { [QUIET_WORK_RESOURCE_ID]: "OFF" } })
		invalidateQuietWorkCache()
		expect(isQuietWorkActive()).toBe(false)
		writeResources({ [QUIET_WORK_RESOURCE_ID]: true })
		expect(isQuietWorkActive()).toBe(true)
	})

	it("org ON turns it on when there is no local choice", async () => {
		await setOrgPolicyForTests({ resources: { [QUIET_WORK_RESOURCE_ID]: "ON" } })
		invalidateQuietWorkCache()
		expect(isQuietWorkActive()).toBe(true)
	})
})

describe("quiet work cache", () => {
	it("reads the resource at most once per TTL window", () => {
		vi.useFakeTimers()
		vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"))
		isQuietWorkEnabled()
		isQuietWorkEnabled()
		isQuietWorkActive()
		expect(state.resourceReads).toBe(1)
		vi.advanceTimersByTime(5_001)
		isQuietWorkEnabled()
		expect(state.resourceReads).toBe(2)
	})

	it("serves the cached value until the TTL ends", () => {
		expect(isQuietWorkEnabled()).toBe(true)
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ resources: { [QUIET_WORK_RESOURCE_ID]: false } }))
		expect(isQuietWorkEnabled()).toBe(true)
	})

	it("invalidateQuietWorkCache forces a fresh read", () => {
		expect(isQuietWorkEnabled()).toBe(true)
		writeResources({ [QUIET_WORK_RESOURCE_ID]: false })
		expect(isQuietWorkEnabled()).toBe(false)
		expect(state.resourceReads).toBe(2)
	})

	it("a new session drops the cached value", () => {
		expect(isQuietWorkEnabled()).toBe(true)
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ resources: { [QUIET_WORK_RESOURCE_ID]: false } }))
		resetToolGroupingSessionState(agentDir)
		expect(isQuietWorkEnabled()).toBe(false)
	})
})

describe("quiet work resource definition", () => {
	it("is on by default and needs no restart", () => {
		expect(getResourceDefinition(QUIET_WORK_RESOURCE_ID)).toMatchObject({
			kind: "extensions",
			defaultEnabled: true,
			restartRequired: false,
		})
	})
})

describe("setQuietWorkOverrideForTest", () => {
	afterEach(() => setQuietWorkOverrideForTest(undefined))

	it("pins the answer even when collapse work is off", () => {
		state.mode = "off"
		setQuietWorkOverrideForTest(true)
		expect(isQuietWorkActive()).toBe(true)
		setQuietWorkOverrideForTest(false)
		state.mode = "tools"
		expect(isQuietWorkActive()).toBe(false)
	})
})
