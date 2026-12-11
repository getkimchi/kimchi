import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { resolve } from "node:path"
import { createInterface } from "node:readline"
import { BINARY_PATH } from "./kimchi-fixture.js"

export async function loginInSeparateProcess(
	fixture: { homeDir: string; workDir: string; fake: { baseUrl: string } },
	token: string,
): Promise<void> {
	const child = spawn(BINARY_PATH, ["login"], {
		cwd: fixture.workDir,
		stdio: ["ignore", "pipe", "pipe"],
		env: {
			...process.env,
			HOME: fixture.homeDir,
			PI_PACKAGE_DIR: resolve(BINARY_PATH, "../../share/kimchi"),
			KIMCHI_CODING_AGENT_DIR: "",
			KIMCHI_API_KEY: "",
			KIMCHI_TEST_HARNESS: "1",
			KIMCHI_E2E_FAKE_BROWSER_OPEN: "1",
			KIMCHI_TELEMETRY_ENABLED: "false",
			KIMCHI_NO_UPDATE_CHECK: "1",
			KIMCHI_REMOTE_ENDPOINT: fixture.fake.baseUrl,
			KIMCHI_WEB_APP_URL: fixture.fake.baseUrl,
		},
	})
	const controller = new AbortController()
	const deadline = setTimeout(() => controller.abort(), 12_000)
	const exited = once(child, "close")
	const stderr = child.stderr
	stderr.resume()
	const lines = createInterface({ input: child.stdout })
	controller.signal.addEventListener(
		"abort",
		() => {
			child.kill("SIGKILL")
			lines.close()
		},
		{ once: true },
	)
	try {
		let delivered = false
		for await (const line of lines) {
			const link = /Kimchi login: (https?:\S+)/.exec(line)?.[1]
			if (!link) continue
			const url = new URL(link)
			assert.equal(url.origin, fixture.fake.baseUrl)
			const callback = new URL(String(url.searchParams.get("callback")))
			assert.equal(callback.hostname, "127.0.0.1")
			callback.searchParams.set("state", String(url.searchParams.get("state")))
			callback.searchParams.set("token", token)
			assert.equal((await fetch(callback, { signal: controller.signal })).ok, true)
			delivered = true
		}
		assert.equal(delivered, true, "CLI login never emitted a callback")
		assert.equal((await exited)[0], 0, "CLI login did not exit successfully")
	} finally {
		clearTimeout(deadline)
		controller.abort()
		await exited
	}
}
