import { mkdirSync } from "node:fs"
import { dirname } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { lock } from "proper-lockfile"
import { readJson, writeJson } from "../../config/json.js"

export async function updateSettings(
	path: string,
	values: { enabled?: boolean; limit?: number },
	onlyIfUndecided = false,
) {
	mkdirSync(dirname(path), { recursive: true })
	const release = await lock(path, { realpath: false, retries: { retries: 20, minTimeout: 10, maxTimeout: 100 } })
	try {
		const settings = readJson(path)
		if (onlyIfUndecided && typeof settings.enabled === "boolean") return settings.enabled
		writeJson(path, { ...settings, ...values })
		return values.enabled
	} finally {
		await release()
	}
}

/** Serialize first-use questions across processes without holding the settings write lock during a dialog. */
export async function choosePreference(path: string, confirm: () => Promise<boolean>) {
	mkdirSync(dirname(path), { recursive: true })
	for (;;) {
		const { enabled } = readJson(path)
		if (typeof enabled === "boolean") return { enabled, asked: false }
		let release: () => Promise<void>
		try {
			release = await lock(`${path}.question`, { realpath: false, retries: 0 })
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ELOCKED") throw error
			await delay(100)
			continue
		}
		try {
			const current = readJson(path).enabled
			if (typeof current === "boolean") return { enabled: current, asked: false }
			const choice = await updateSettings(path, { enabled: await confirm() }, true)
			return { enabled: choice === true, asked: true }
		} finally {
			await release()
		}
	}
}
