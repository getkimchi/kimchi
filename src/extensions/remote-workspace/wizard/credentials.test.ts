import { describe, expect, it, vi } from "vitest"
import { RemoteAuthError, RemoteNetworkError } from "../../../sandbox/cloud/types.js"
import { createCredentialsReloader, loadCredentials } from "./credentials.js"
import { type CredentialsState, initialWizardState, type WizardState, withCredentials } from "./state.js"

function client(
	mappings: () => Promise<Record<string, string>>,
	summaries: () => Promise<Array<{ id: string; name: string; hostPattern: string }>> = async () => [],
) {
	return { getSecretMappings: vi.fn(mappings), listSecretSummaries: vi.fn(summaries) }
}

describe("loadCredentials", () => {
	it("sorts by the shown title and adds the name and host it knows", async () => {
		const c = client(
			async () => ({ NPM_TOKEN: "s-2", GH_TOKEN: "s-1" }),
			async () => [{ id: "s-1", name: "Github token", hostPattern: "github.com" }],
		)
		const { signal } = new AbortController()
		await expect(loadCredentials(c, signal)).resolves.toEqual({
			status: "loaded",
			rows: [
				{ env: "GH_TOKEN", secretId: "s-1", name: "Github token", host: "github.com" },
				{ env: "NPM_TOKEN", secretId: "s-2", name: undefined, host: undefined },
			],
		})
		expect(c.getSecretMappings).toHaveBeenCalledWith(signal)
		expect(c.listSecretSummaries).toHaveBeenCalledWith(signal)
	})

	it("sorts by name, not by env var", async () => {
		const c = client(
			async () => ({ A_TOKEN: "s-1", B_TOKEN: "s-2" }),
			async () => [
				{ id: "s-1", name: "zeta", hostPattern: "" },
				{ id: "s-2", name: "Alpha", hostPattern: "" },
			],
		)
		const result = await loadCredentials(c)
		expect(result.status === "loaded" && result.rows.map((r) => r.env)).toEqual(["B_TOKEN", "A_TOKEN"])
	})

	it("sorts a row without a name by its env var among the names", async () => {
		const c = client(
			async () => ({ A_TOKEN: "s-1", MIDDLE: "s-2", C_TOKEN: "s-3" }),
			async () => [
				{ id: "s-1", name: "zeta", hostPattern: "" },
				{ id: "s-3", name: "alpha", hostPattern: "" },
			],
		)
		const result = await loadCredentials(c)
		expect(result.status === "loaded" && result.rows.map((r) => r.env)).toEqual(["C_TOKEN", "MIDDLE", "A_TOKEN"])
	})

	it("sorts rows with the same name by env var", async () => {
		const c = client(
			async () => ({ GH_TOKEN: "s-1", GITHUB_TOKEN: "s-2", AAA: "s-3" }),
			async () => [
				{ id: "s-1", name: "Github", hostPattern: "github.com" },
				{ id: "s-2", name: "Github", hostPattern: "github.com" },
				{ id: "s-3", name: "Github", hostPattern: "github.com" },
			],
		)
		const result = await loadCredentials(c)
		expect(result.status === "loaded" && result.rows.map((r) => r.env)).toEqual(["AAA", "GH_TOKEN", "GITHUB_TOKEN"])
	})

	it("loads both lists at the same time", () => {
		const c = client(() => new Promise(() => {}))
		void loadCredentials(c)
		expect(c.listSecretSummaries).toHaveBeenCalledTimes(1)
	})

	it("still gives rows when the names do not load", async () => {
		const c = client(
			async () => ({ A: "s-1" }),
			async () => Promise.reject(new Error("no")),
		)
		await expect(loadCredentials(c)).resolves.toMatchObject({ status: "loaded", rows: [{ env: "A", secretId: "s-1" }] })
	})

	it("loads an empty list", async () => {
		await expect(loadCredentials(client(async () => ({})))).resolves.toEqual({ status: "loaded", rows: [] })
	})

	it.each([
		["the server's reason", new RemoteAuthError("Forbidden https://x", 403, "no access"), "no access"],
		["the message without one", new RemoteAuthError("Forbidden", 403), "Forbidden"],
		["a network error", new RemoteNetworkError("HTTP 500"), "HTTP 500"],
		["a thrown text", "oops", "oops"],
	])("a failure gives %s", async (_label, err, message) => {
		await expect(loadCredentials(client(async () => Promise.reject(err)))).resolves.toEqual({
			status: "failed",
			message,
		})
	})
})

describe("createCredentialsReloader", () => {
	const loaded = (env: string): CredentialsState => ({ status: "loaded", rows: [{ env, secretId: `s-${env}` }] })

	function harness(initial: CredentialsState) {
		let state: WizardState = withCredentials(initialWizardState({ firstWorkspace: false, name: "p" }), initial)
		const pending: Array<(next: CredentialsState) => void> = []
		const reload = createCredentialsReloader(() => new Promise((resolve) => pending.push(resolve)))
		return {
			reload: () =>
				reload((fn) => {
					state = fn(state)
				}),
			settle: async (i: number, next: CredentialsState) => {
				pending[i]?.(next)
				await Promise.resolve()
			},
			credentials: () => state.credentials,
		}
	}

	it("shows loading after a failed load, then the list", async () => {
		const h = harness({ status: "failed", message: "x" })
		h.reload()
		expect(h.credentials()).toEqual({ status: "loading" })
		await h.settle(0, loaded("A"))
		expect(h.credentials()).toEqual(loaded("A"))
	})

	it("keeps loaded rows on screen until the new list arrives", async () => {
		const h = harness(loaded("A"))
		h.reload()
		expect(h.credentials()).toEqual(loaded("A"))
		await h.settle(0, loaded("B"))
		expect(h.credentials()).toEqual(loaded("B"))
	})

	it("ignores an older reload that ends last", async () => {
		const h = harness(loaded("A"))
		h.reload()
		h.reload()
		await h.settle(1, loaded("NEW"))
		await h.settle(0, loaded("OLD"))
		expect(h.credentials()).toEqual(loaded("NEW"))
	})
})
