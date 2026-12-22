import { describe, expect, it } from "vitest"
import { START_MODEL_ENV_KEY } from "./constants.js"
import { isApplyingStartModel, takeStartModel, whileApplyingStartModel } from "./start-model.js"

describe("takeStartModel", () => {
	it("returns the value and removes it from the env", () => {
		const env: NodeJS.ProcessEnv = { [START_MODEL_ENV_KEY]: "kimchi-dev/kimi-k2.6" }

		expect(takeStartModel(env)).toBe("kimchi-dev/kimi-k2.6")
		expect(START_MODEL_ENV_KEY in env).toBe(false)
	})

	it("returns nothing on a second call", () => {
		const env: NodeJS.ProcessEnv = { [START_MODEL_ENV_KEY]: "kimchi-dev/kimi-k2.6" }
		takeStartModel(env)

		expect(takeStartModel(env)).toBeUndefined()
	})

	it("returns nothing when the env var is missing", () => {
		expect(takeStartModel({})).toBeUndefined()
	})

	it("removes an empty value and returns nothing", () => {
		const env: NodeJS.ProcessEnv = { [START_MODEL_ENV_KEY]: "" }

		expect(takeStartModel(env)).toBeUndefined()
		expect(START_MODEL_ENV_KEY in env).toBe(false)
	})

	it("reads process.env by default", () => {
		process.env[START_MODEL_ENV_KEY] = "kimchi-dev/auto"
		try {
			expect(takeStartModel()).toBe("kimchi-dev/auto")
			expect(process.env[START_MODEL_ENV_KEY]).toBeUndefined()
		} finally {
			delete process.env[START_MODEL_ENV_KEY]
		}
	})
})

describe("whileApplyingStartModel", () => {
	it("is set only while the switch runs", async () => {
		expect(isApplyingStartModel()).toBe(false)
		const seen = await whileApplyingStartModel(async () => isApplyingStartModel())
		expect(seen).toBe(true)
		expect(isApplyingStartModel()).toBe(false)
	})

	it("is cleared when the switch throws", async () => {
		await expect(
			whileApplyingStartModel(async () => {
				throw new Error("no key")
			}),
		).rejects.toThrow("no key")
		expect(isApplyingStartModel()).toBe(false)
	})
})
