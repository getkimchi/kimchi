import { fileURLToPath } from "node:url"
import { expect, it } from "vitest"
import { startAcpFixture } from "./support/acp-fixture.js"
import { newSession, prompt, waitFor } from "./support/scenarios.js"

const extensionPath = fileURLToPath(new URL("../fixtures/remote-completion-extension.js", import.meta.url))
const WORKSPACE_PATH = "/ai-optimizer/v1beta/organizations/org-picked/workspaces/ws-test"

it("recovers a running remote run in the SSO organization picked at sign-in", async () => {
	// The fake verifyKey resolves the default org unless the request names
	// another one, so a dropped org header shows up as org-default.
	const fixture = await startAcpFixture({
		artifactName: "remote-sso-org",
		extensionPath,
		oauth: { refreshedAccessToken: "fresh-access", orgId: "org-picked" },
		workspaceApi: { defaultOrganizationId: "org-default" },
		responses: [{ stream: ["ready"] }],
	})
	try {
		const a = await newSession(fixture, fixture.workDir)
		expect((await prompt(fixture, a, "hello")).stopReason).toBe("end_turn")
		await prompt(fixture, a, "/seed-remote-running")
		await fixture.conn.request("session/close", { sessionId: a })

		await fixture.conn.request("session/load", { sessionId: a, cwd: fixture.workDir, mcpServers: [] })
		await waitFor(
			() => fixture.fake.requests.some((request) => request.url.startsWith(WORKSPACE_PATH)),
			(found) => found,
		)

		const verify = fixture.fake.requests.find(
			(request) => request.url === "/ai-optimizer/v1beta/workspace-tokens:verifyKey",
		)
		// The startup refresh replaced the token. The org must survive that.
		expect(verify?.headers.authorization).toBe("Bearer fresh-access")
		expect(verify?.headers["x-castai-organization-id"]).toBe("org-picked")
		expect(fixture.fake.requests.filter((request) => request.url.includes("org-default"))).toEqual([])
	} finally {
		await fixture.stop()
	}
})
