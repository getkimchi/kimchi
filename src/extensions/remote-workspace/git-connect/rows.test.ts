import { describe, expect, it } from "vitest"
import type { GitApp } from "./client.js"
import { canSignIn, doneHosts, GIT_STATUS_TEXT, gitRows, gitSummary, providerName } from "./rows.js"

const HOSTS = { github: "github.com", gitlab: "gitlab.com", other: "sentry.io" } as const

function app(id: string, provider: GitApp["provider"], state: GitApp["state"], host: string = HOSTS[provider]): GitApp {
	return { id, name: id, provider, host, state }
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

	it("lists other apps with their name and host, in the same states as git apps", () => {
		expect(
			statuses([
				app("Sentry", "other", "never"),
				app("Jira", "other", "error", "example.atlassian.net"),
				app("Linear", "other", "connected", "linear.app"),
			]),
		).toEqual([
			"Sentry · sentry.io not connected",
			"Jira · example.atlassian.net reconnect",
			"Linear · linear.app ✓ connected",
			"Continue",
		])
	})

	it("shows a second other app for a done host as not needed", () => {
		expect(
			statuses([
				app("Sentry", "other", "connected"),
				app("Sentry-old", "other", "never"),
				app("Linear", "other", "never", "linear.app"),
			]),
		).toEqual([
			"Sentry · sentry.io ✓ connected",
			"Sentry-old · sentry.io not needed",
			"Linear · linear.app not connected",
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

	it("works the same for other apps", () => {
		const rows = gitRows([
			app("a", "other", "never"),
			app("b", "other", "disconnected", "linear.app"),
			app("c", "other", "connected", "jira.example.com"),
			app("d", "other", "never", "jira.example.com"),
		])
		expect(rows.map((r) => canSignIn(r))).toEqual([true, true, false, false, false])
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

	it("adds the number of connected other apps after GitHub and GitLab", () => {
		expect(
			gitSummary([
				app("a", "github", "connected"),
				app("b", "gitlab", "never"),
				app("s", "other", "connected"),
				app("l", "other", "connected", "linear.app"),
				app("j", "other", "never", "jira.example.com"),
			]),
		).toBe("GitHub connected, GitLab not connected, +2 more connected")
	})

	it("leaves other apps out when none of them is connected", () => {
		expect(gitSummary([app("a", "github", "never"), app("s", "other", "never")])).toBe("GitHub not connected")
	})

	it("counts connected other apps alone when the org has no git apps", () => {
		expect(gitSummary([app("s", "other", "connected"), app("l", "other", "never", "linear.app")])).toBe("1 connected")
		expect(gitSummary([app("s", "other", "never")])).toBe("none connected")
	})
})

describe("providerName", () => {
	it("spells the providers as they brand themselves", () => {
		expect(providerName("github")).toBe("GitHub")
		expect(providerName("gitlab")).toBe("GitLab")
	})
})
