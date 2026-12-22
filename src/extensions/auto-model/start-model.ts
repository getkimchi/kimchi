import { START_MODEL_ENV_KEY } from "./constants.js"

/**
 * Reads the start model once and removes it, so subagents, bash commands and
 * a nested kimchi started later do not inherit it.
 */
export function takeStartModel(env: NodeJS.ProcessEnv = process.env): string | undefined {
	const value = env[START_MODEL_ENV_KEY]
	delete env[START_MODEL_ENV_KEY]
	return value || undefined
}

let applying = false

/**
 * Marks the switch to the start model, so `model_select` listeners can tell it
 * from a switch the user made (the feedback survey must not ask why).
 */
export async function whileApplyingStartModel<T>(run: () => Promise<T>): Promise<T> {
	applying = true
	try {
		return await run()
	} finally {
		applying = false
	}
}

export function isApplyingStartModel(): boolean {
	return applying
}
