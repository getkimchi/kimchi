import { expect, it } from "vitest"
import { AuthStorage } from "../../node_modules/@earendil-works/pi-coding-agent/dist/core/auth-storage.js"
import { CODEX_PROVIDER_ID, KIMCHI_PROVIDER_ID } from "../kimchi-provider.js"
import { agentDirCredentials } from "./agent-dir-credentials.js"

it("routes only Kimchi logins to HOME and keeps stage providers separate across reads and writes", async () => {
	const stageKey = { type: "api_key", key: "stage" } as const
	const homeKey = { type: "api_key", key: "home" } as const
	const stage = AuthStorage.inMemory({ [CODEX_PROVIDER_ID]: stageKey })
	const home = AuthStorage.inMemory({ [KIMCHI_PROVIDER_ID]: homeKey, other: homeKey })
	const store = agentDirCredentials(stage, home)

	expect(await store.read(KIMCHI_PROVIDER_ID)).toEqual(homeKey)
	expect(await store.read(CODEX_PROVIDER_ID)).toEqual(stageKey)
	expect(await store.read("other")).toBeUndefined()
	expect((await store.list()).map(({ providerId }) => providerId).sort()).toEqual(
		[KIMCHI_PROVIDER_ID, CODEX_PROVIDER_ID].sort(),
	)

	await store.modify("kimchi-dev/openai", async () => homeKey)
	expect(await home.read("kimchi-dev/openai")).toEqual(homeKey)
	expect(await stage.read("kimchi-dev/openai")).toBeUndefined()
	await store.delete(CODEX_PROVIDER_ID)
	expect(await stage.read(CODEX_PROVIDER_ID)).toBeUndefined()
	expect(await home.read("other")).toEqual(homeKey)
})
