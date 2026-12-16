import { execFile, type spawn as nodeSpawn } from "node:child_process"
import { EventEmitter } from "node:events"
import { existsSync, realpathSync } from "node:fs"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { platform, tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { nextTick } from "node:process"
import { fileURLToPath } from "node:url"
import { inspect, promisify } from "node:util"
import type CrossSpawn from "cross-spawn"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { openUrl } from "../../../node_modules/pi-mcp-adapter/utils.ts"
import { createExtensionApi } from "../__mocks__/extension-api.js"

const spawn = vi.hoisted(() => vi.fn<typeof nodeSpawn>())
vi.mock("node:child_process", async (importOriginal) => ({
	...(await importOriginal<typeof import("node:child_process")>()),
	spawn,
}))
vi.mock("node:os", async (importOriginal) => {
	const os = await importOriginal<typeof import("node:os")>()
	return { ...os, platform: vi.fn(os.platform) }
})

const execFileAsync = promisify(execFile)
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..")
const url =
	"https://127.0.0.1:8080/authorize?client_id=fixture-client&redirect_uri=http%3A%2F%2F127.0.0.1%3A65432%2Fcallback&state=fixture-state&code_challenge=fixture-challenge&code_challenge_method=S256"
const launchOptions = { stdio: "ignore", detached: true } as const

function successfulLaunch<TChildProcess>(): TChildProcess {
	const child = Object.assign(new EventEmitter(), { unref: vi.fn() })
	nextTick(() => child.emit("exit", 0, null))
	return child as unknown as TChildProcess
}

function redactUrlQueries(text: string): string {
	return text.replace(/https?:\/\/[^\s"'`]+/gi, (uri) => uri.replace(/([?&][^&=\s]+)=[^&\s"'`]+/g, "$1=<redacted>"))
}

async function verifyNativeLauncherArtifact(artifact: string, browser: string, output: string): Promise<void> {
	const script = `
		import { pathToFileURL } from "node:url"
		import { createRequire } from "node:module"
		import { realpathSync } from "node:fs"
		const crossSpawn = createRequire(realpathSync(process.env.TEST_LAUNCHER_MODULE))("cross-spawn")
		const { openUrl } = await import(pathToFileURL(process.env.TEST_LAUNCHER_MODULE).href)
		const controller = new AbortController()
		// A bare eval driver must stay alive while the launcher and its timer are unref'd.
		const keepAlive = setTimeout(() => {}, 10_000)
		try {
			await openUrl({ exec: async () => { throw new Error("unexpected pi.exec") } }, process.env.TEST_LAUNCHER_URL, process.env.TEST_LAUNCHER_BROWSER, controller.signal)
		} catch (error) {
			const result = crossSpawn.sync(process.env.TEST_LAUNCHER_BROWSER, [process.env.TEST_LAUNCHER_URL], { encoding: "utf8", timeout: 10_000 })
			throw new Error(error.message + "\\n" + JSON.stringify({ status: result.status, stdout: result.stdout, stderr: result.stderr, error: result.error?.message }))
		} finally {
			clearTimeout(keepAlive)
		}
	`
	try {
		await execFileAsync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script], {
			cwd: REPO_ROOT,
			env: {
				...process.env,
				TEST_LAUNCHER_MODULE: artifact,
				TEST_LAUNCHER_URL: url,
				TEST_LAUNCHER_BROWSER: browser,
			},
			timeout: 10_000,
		})
	} catch (error) {
		// execFile keeps child stderr on the error object, not in the rejection message.
		const detail = inspect(error, { depth: 2, breakLength: 120 })
		throw new Error(`Failed to verify ${artifact}: ${redactUrlQueries(detail)}`)
	}
	await vi.waitFor(async () => expect((await readFile(output, "utf8")).trimEnd().replace(/^"|"$/g, "")).toBe(url), {
		timeout: 5000,
		interval: 50,
	})
}

function createBrowserApi() {
	const { api } = createExtensionApi()
	return { ...api, exec: vi.fn(async () => ({ code: 0, killed: false, stderr: "", stdout: "", truncated: false })) }
}

describe("openUrl", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		vi.mocked(platform).mockReturnValue("win32")
		vi.mocked(spawn).mockImplementation(() => successfulLaunch<ReturnType<typeof nodeSpawn>>())
	})

	it("opens the default Windows target without cmd.exe", async () => {
		const api = createBrowserApi()

		await openUrl(api, url)

		expect(spawn).toHaveBeenCalledExactlyOnceWith("rundll32", ["url.dll,FileProtocolHandler", url], launchOptions)
	})

	it("launches an executable browser override directly", async () => {
		const api = createBrowserApi()
		const browser = "C:\\Browsers\\firefox.exe"

		await openUrl(api, url, browser)

		expect(spawn).toHaveBeenCalledExactlyOnceWith(browser, [url], launchOptions)
	})

	it.each(["file:///C:/Windows/System32/calc.exe", "ms-settings:privacy"])("rejects %s", async (target) => {
		const api = createBrowserApi()

		await expect(openUrl(api, target)).rejects.toThrow("only http and https URLs are opened")
		expect(spawn).not.toHaveBeenCalled()
	})

	it("redacts query values but preserves their names", () => {
		const input = "https://example.com/authorize?state=sensitive&code_challenge=private&code_challenge_method=S256"
		expect(redactUrlQueries(input)).toBe(
			"https://example.com/authorize?state=<redacted>&code_challenge=<redacted>&code_challenge_method=<redacted>",
		)
	})

	it.runIf(process.platform === "win32")(
		"forwards the complete URL to a real helper in both launcher artifacts",
		async () => {
			const directory = await mkdtemp(join(tmpdir(), "kimchi batch launcher space "))
			const browser = join(directory, "oauth helper.cmd")
			try {
				await writeFile(browser, '@echo off\r\necho "%~1">"%~dp0received-url.txt"\r\n')
				for (const artifact of ["utils.ts", "dist/utils.js"]) {
					await verifyNativeLauncherArtifact(
						join(REPO_ROOT, "node_modules/pi-mcp-adapter", artifact),
						browser,
						join(directory, "received-url.txt"),
					)
				}
			} finally {
				await rm(directory, { recursive: true, force: true })
			}
		},
		15_000,
	)
})

describe.runIf(process.platform === "win32")("cross-spawn with a batch file that forwards its arguments", () => {
	// Resolve it from the adapter, so the test covers the version that ships.
	const adapterRequire = createRequire(realpathSync(join(REPO_ROOT, "node_modules/pi-mcp-adapter/utils.ts")))
	const crossSpawn: typeof CrossSpawn = adapterRequire("cross-spawn")
	let directory: string

	beforeEach(async () => {
		directory = await mkdtemp(join(tmpdir(), "kimchi batch arguments "))
		await writeFile(
			join(directory, "write-args.cjs"),
			'require("node:fs").writeFileSync("args.json", JSON.stringify(process.argv.slice(2)))',
		)
		// npm.cmd and npx.cmd forward %* in the same way.
		await writeFile(join(directory, "forward.cmd"), `@echo off\r\n"${process.execPath}" "%~dp0write-args.cjs" %*\r\n`)
	})

	afterEach(async () => {
		await rm(directory, { recursive: true, force: true })
	})

	async function forwardArguments(args: string[]): Promise<unknown> {
		const result = crossSpawn.sync(join(directory, "forward.cmd"), args, {
			cwd: directory,
			encoding: "utf8",
			timeout: 10_000,
		})
		expect(result.error ?? null).toBeNull()
		return JSON.parse(await readFile(join(directory, "args.json"), "utf8"))
	}

	// GHSA-ghv9-86vm-4v8m
	it("does not run a command hidden in an argument", async () => {
		const argument = '" & echo injected>injected.txt & "'

		const received = await forwardArguments([argument])

		expect(existsSync(join(directory, "injected.txt"))).toBe(false)
		expect(received).toEqual([argument])
	}, 15_000)

	it("forwards npx-style arguments unchanged", async () => {
		const args = ["-y", "@scope/server@1.2.3", "--root", "C:\\Program Files\\data dir\\", "--url", url, ""]

		expect(await forwardArguments(args)).toEqual(args)
	}, 15_000)
})
