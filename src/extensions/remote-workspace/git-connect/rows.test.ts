import { describe, expect, it } from "vitest"
import type { GitApp } from "./client.js"
import { canSignIn, doneHosts, GIT_STATUS_TEXT, gitRows, gitSummary, providerName } from "./rows.js"

function app(id: string, provider: GitApp["provider"], state: GitApp["state"]): GitApp {
	return { id, name: id, provider, host: provider === "github" ? "github.com" : "gitlab.com", state }
}

function statuses(apps: GitApp[]) {
	return gitRows(apps).map((r) => (r.kind === "app" ? `${r.label} ${GIT_STATUS_TEXT[r.status]}` : "Continue"))
}

describe("gitRows", () => {
	it("labels each app with its name and host and ends with Continue", () => {
		expect(statuses([app("Github", "github", "never"), app("Gitlab", "gitlab", "never")])).toEqual([
			"Github · github.com not connected",
			"Gitlab · gitlab.com not connected",
			"Continue",
		])
	})

	it("is only Continue without apps", () => {
		expect(gitRows([])).toEqual([{ kind: "continue" }])
	})

	it("shows a connected app as connected", () => {
		expect(statuses([app("Github", "github", "connected")])[0]).toBe("Github · github.com ✓ connected")
	})

	it("shows the other apps of a done host as not needed, whatever their state", () => {
		expect(
			statuses([
				app("Github", "github", "never"),
				app("Github-kimchi", "github", "connected"),
				app("Github-old", "github", "disconnected"),
				app("Gitlab", "gitlab", "never"),
			]),
		).toEqual([
			"Github · github.com not needed",
			"Github-kimchi · github.com ✓ connected",
			"Github-old · github.com not needed",
			"Gitlab · gitlab.com not connected",
			"Continue",
		])
	})

	it("asks to reconnect DISCONNECTED and ERROR apps", () => {
		expect(statuses([app("A", "github", "disconnected"), app("B", "gitlab", "error")])).toEqual([
			"A · github.com reconnect",
			"B · gitlab.com reconnect",
			"Continue",
		])
	})
})

describe("canSignIn", () => {
	it("is true only for not connected and reconnect rows", () => {
		const rows = gitRows([
			app("a", "github", "never"),
			app("b", "github", "error"),
			app("c", "gitlab", "connected"),
			app("d", "gitlab", "never"),
		])
		expect(rows.map((r) => canSignIn(r))).toEqual([true, true, false, false, false])
		expect(canSignIn(undefined)).toBe(false)
	})
})

describe("doneHosts", () => {
	it("holds the hosts with any connected app", () => {
		expect([...doneHosts([app("a", "github", "connected"), app("b", "gitlab", "error")])]).toEqual(["github.com"])
		expect(doneHosts([]).size).toBe(0)
	})
})

describe("gitSummary", () => {
	it("names only the hosts the org has apps for", () => {
		expect(gitSummary([app("a", "github", "connected"), app("b", "gitlab", "never")])).toBe(
			"GitHub connected, GitLab not connected",
		)
		expect(gitSummary([app("b", "gitlab", "disconnected")])).toBe("GitLab not connected")
		expect(gitSummary([app("a", "github", "never"), app("a2", "github", "connected")])).toBe("GitHub connected")
	})

	it("is none without apps", () => {
		expect(gitSummary([])).toBe("none")
	})
})

describe("providerName", () => {
	it("spells the providers as they brand themselves", () => {
		expect(providerName("github")).toBe("GitHub")
		expect(providerName("gitlab")).toBe("GitLab")
	})
})
