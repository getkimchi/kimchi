import { execFileSync } from "node:child_process"
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
	createReviewExecutionController,
	executeReviewCommand,
	type ReviewApprovalRequest,
	type ReviewApprovalStatus,
	type ReviewExecutionEvent,
} from "./execution.js"
import {
	detectReviewNetworkBoundary,
	REVIEW_NETWORK_BOUNDARY_TESTING,
	type ReviewNetworkBoundary,
} from "./network-boundary.js"
import type { ReviewWorktree } from "./types.js"

// Assembled from parts so log redaction never rewrites the fixture.
const credentialUrl = ["http://", "user", ":", "secret", "@example.test/"].join("")

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", ["-C", cwd, ...args], {
		encoding: "utf8",
		env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", LC_ALL: "C" },
		stdio: ["ignore", "pipe", "pipe"],
	}).trim()
}

function linkedWorktree(root: string): {
	worktree: ReviewWorktree
	repository: string
	gitAdminDir: string
	commonDir: string
} {
	const repository = join(root, "repository")
	const checkout = join(root, "checkout")
	mkdirSync(repository)
	git(repository, "init", "--initial-branch=main")
	git(repository, "config", "user.name", "Reviewer Test")
	git(repository, "config", "user.email", "review@localhost")
	writeFileSync(join(repository, "tracked.txt"), "tracked\n")
	git(repository, "add", "tracked.txt")
	git(repository, "commit", "-m", "base")
	git(repository, "worktree", "add", "--detach", checkout, "HEAD")
	const gitAdminDir = realpathSync(resolve(checkout, git(checkout, "rev-parse", "--git-dir")))
	const commonDir = realpathSync(resolve(checkout, git(checkout, "rev-parse", "--git-common-dir")))
	return { worktree: Object.assign(fixtureWorktree(checkout), { gitAdminDir }), repository, gitAdminDir, commonDir }
}

function writableBinds(args: readonly string[]): string[][] {
	const binds: string[][] = []
	for (let index = 0; index < args.length; index++) {
		if (args[index] === "--bind") binds.push(args.slice(index, index + 3))
	}
	return binds
}

function fixtureWorktree(root: string): ReviewWorktree {
	const homeDir = join(root, "home")
	const scratchDir = join(root, "scratch")
	const cacheDir = join(root, "cache")
	const buildDir = join(root, "build")
	for (const path of [homeDir, scratchDir, cacheDir, buildDir]) mkdirSync(path, { recursive: true })
	const userConfig = join(homeDir, ".npmrc")
	writeFileSync(userConfig, "")
	writeFileSync(join(homeDir, ".npmrc-global"), "")
	return {
		id: "writer",
		kind: "reviewer",
		revision: "head",
		path: root,
		pinnedSha: "a".repeat(40),
		scratchDir,
		buildDir,
		cacheDir,
		homeDir,
		transportDir: `${root}-coordinator-env`,
		env: {
			HOME: homeDir,
			TMPDIR: scratchDir,
			TMP: scratchDir,
			TEMP: scratchDir,
			XDG_CACHE_HOME: join(cacheDir, "xdg"),
			XDG_CONFIG_HOME: join(homeDir, ".config"),
			XDG_DATA_HOME: join(homeDir, ".local", "share"),
			NPM_CONFIG_USERCONFIG: userConfig,
			NPM_CONFIG_GLOBALCONFIG: join(homeDir, ".npmrc-global"),
			npm_config_cache: join(cacheDir, "npm"),
			CARGO_TARGET_DIR: join(buildDir, "target"),
		},
	}
}

describe("real OS offline network boundary", () => {
	let root: string
	let worktree: ReviewWorktree
	let boundary: ReviewNetworkBoundary | undefined
	let server: Server | undefined

	beforeEach(async () => {
		root = mkdtempSync(join(tmpdir(), "review-network-boundary-"))
		worktree = fixtureWorktree(root)
		boundary = await detectReviewNetworkBoundary()
	})

	afterEach(async () => {
		vi.unstubAllEnvs()
		if (server)
			await new Promise<void>((resolve, reject) => server?.close((error) => (error ? reject(error) : resolve())))
		server = undefined
		rmSync(`${root}-coordinator-env`, { recursive: true, force: true })
		rmSync(root, { recursive: true, force: true })
	})

	function approval() {
		return vi.fn(
			async (_request: ReviewApprovalRequest, _execution: ReviewExecutionEvent): Promise<ReviewApprovalStatus> =>
				"approved",
		)
	}

	it("prevents the exact npm HTTP install offline and allows only an approved online retry", async (ctx) => {
		const dependency = join(root, "dependency-source")
		mkdirSync(dependency, { recursive: true })
		writeFileSync(
			join(dependency, "package.json"),
			JSON.stringify({ name: "stage3-local-dependency", version: "1.0.0", main: "index.js" }),
		)
		writeFileSync(join(dependency, "index.js"), "module.exports = 'local fixture'\n")
		execFileSync("npm", ["pack", dependency, "--pack-destination", root], { stdio: "ignore" })
		const tarballName = readdirSync(root).find((name) => name.endsWith(".tgz"))
		expect(tarballName).toBeDefined()
		const tarball = join(root, tarballName ?? "")
		let requests = 0
		server = createServer((_request, response) => {
			requests++
			response.writeHead(200, { "content-type": "application/octet-stream" })
			response.end(readFileSync(tarball))
		})
		await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve))
		const port = (server.address() as AddressInfo).port
		writeFileSync(
			join(worktree.path, "package.json"),
			JSON.stringify({
				name: "offline-boundary-fixture",
				scripts: {
					test: `npm install --offline=false --ignore-scripts --no-audit --no-fund http://127.0.0.1:${port}/dependency.tgz`,
				},
			}),
		)
		const controller = createReviewExecutionController({
			mode: "local",
			worktree,
			networkBoundary: boundary ?? null,
		})
		const approve = approval()
		if (!boundary) approve.mockResolvedValueOnce("declined")
		controller.bindApprover(approve)
		const input = { command: "npm test", cwd: worktree.path, intendedCheck: "HTTP dependency install" }
		const offline = await controller.execute(input)
		if (boundary) {
			expect(offline.status).not.toBe("passed")
			expect(offline).toMatchObject({ network: "offline", networkBoundary: boundary.kind })
		} else {
			expect(offline).toMatchObject({ status: "blocked", network: "unenforced", approval: "declined" })
		}
		expect(offline.output.trim()).not.toBe("")
		expect(requests).toBe(0)
		expect(existsSync(join(worktree.path, "node_modules"))).toBe(false)

		const online = await controller.execute({ ...input, online: true, toolCallId: "approved-http-retry" })
		expect(online, JSON.stringify(online)).toMatchObject({
			status: "passed",
			network: "approved-online",
			approval: "approved",
		})
		expect(requests).toBeGreaterThan(0)
		expect(existsSync(join(worktree.path, "node_modules", "stage3-local-dependency", "index.js"))).toBe(true)
		if (!boundary)
			ctx.skip("No OS network boundary available; unavailable-containment approval and approved retry verified instead")
	}, 30_000)

	it("uses private npm config and a narrow credential-free environment through real package managers", async (ctx) => {
		if (!boundary) {
			ctx.skip("No OS network boundary available; unavailable-containment behavior is covered by the HTTP regression")
			return
		}
		const maliciousConfig = join(root, "credential-bearing.npmrc")
		writeFileSync(maliciousConfig, `registry=${credentialUrl}\n_authToken=secret`)
		for (const [key, value] of Object.entries({
			NPM_CONFIG_USERCONFIG: maliciousConfig,
			NPM_CONFIG_REGISTRY: credentialUrl,
			YARN_NPM_AUTH_IDENT: "secret",
			GONOSUMDB: "secret",
			GONOSUMCHECK: "secret",
			CARGO_REGISTRIES_PRIVATE_INDEX: credentialUrl,
			UV_INDEX: credentialUrl,
			NODE_AUTH_TOKEN: "secret",
		})) {
			vi.stubEnv(key, value)
		}
		const controller = createReviewExecutionController({ mode: "local", worktree, networkBoundary: boundary })
		const command = async (code: string) => {
			return controller.execute({ command: code, cwd: worktree.path, intendedCheck: "offline package configuration" })
		}
		const npm = await command("npm config get userconfig && npm config get registry")
		expect(npm, JSON.stringify(npm)).toMatchObject({ status: "passed" })
		expect(npm.output).toContain(worktree.env.NPM_CONFIG_USERCONFIG)
		expect(npm.output).toContain("https://registry.npmjs.org/")
		expect(npm.output).not.toContain("secret")
		writeFileSync(
			join(worktree.path, "inspect-env.cjs"),
			`console.log(JSON.stringify(Object.fromEntries(["GONOSUMDB","GONOSUMCHECK","NPM_CONFIG_REGISTRY","YARN_NPM_AUTH_IDENT","CARGO_REGISTRIES_PRIVATE_INDEX","UV_INDEX","NODE_AUTH_TOKEN"].map(key => [key, process.env[key] ?? null]))))`,
		)
		const variables = await command("node inspect-env.cjs")
		expect(JSON.parse(variables.output)).toEqual({
			GONOSUMDB: null,
			GONOSUMCHECK: null,
			NPM_CONFIG_REGISTRY: "https://registry.npmjs.org/",
			YARN_NPM_AUTH_IDENT: null,
			CARGO_REGISTRIES_PRIVATE_INDEX: null,
			UV_INDEX: null,
			NODE_AUTH_TOKEN: null,
		})
		try {
			execFileSync("pnpm", ["--version"], { stdio: "ignore" })
			const pnpm = await command("pnpm config get userconfig && pnpm config get registry")
			expect(pnpm.status).toBe("passed")
			expect(pnpm.output).toContain(worktree.env.NPM_CONFIG_USERCONFIG)
			expect(pnpm.output).toContain("https://registry.npmjs.org/")
		} catch {
			// pnpm is optional on development machines; npm exercised the required path above.
		}
	}, 30_000)

	it("allows linked-worktree index refreshes but not main repository or object writes", async (ctx) => {
		if (!boundary || boundary.kind === "unshare-net") {
			ctx.skip("The selected OS network boundary does not confine filesystem writes")
			return
		}
		const linked = linkedWorktree(root)
		worktree = linked.worktree
		const controller = createReviewExecutionController({ mode: "local", worktree, networkBoundary: boundary })
		const execute = (command: string) =>
			controller.execute({ command, cwd: worktree.path, intendedCheck: "linked Git metadata boundary" })

		const refreshed = await execute("git update-index --refresh")
		expect(refreshed, JSON.stringify(refreshed)).toMatchObject({ status: "passed", network: "offline" })

		const objectWrite = join(linked.commonDir, "objects", "review-write.txt")
		const deniedObjects = await execute(`printf denied > ${objectWrite}`)
		expect(deniedObjects).toMatchObject({ status: "failed", network: "offline" })
		expect(existsSync(objectWrite)).toBe(false)

		const mainWorktreeWrite = join(linked.repository, "review-write.txt")
		const deniedMainWorktree = await execute(`printf denied > ${mainWorktreeWrite}`)
		expect(deniedMainWorktree).toMatchObject({ status: "failed", network: "offline" })
		expect(existsSync(mainWorktreeWrite)).toBe(false)
	}, 30_000)

	it("supports ignored-stdio grandchildren through bwrap without weakening containment", async (ctx) => {
		if (boundary?.kind !== "bwrap") {
			ctx.skip("This regression requires the Linux bwrap boundary")
			return
		}
		writeFileSync(
			join(worktree.path, "ignored-stdio.cjs"),
			`const { spawnSync } = require("node:child_process")
const { writeFileSync } = require("node:fs")
const grandchild = spawnSync(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" })
if (grandchild.error) throw grandchild.error
if (grandchild.status !== 0) throw new Error(\`Grandchild exited with \${grandchild.status}\`)
writeFileSync("/dev/null", "discard\\n")
console.log("ignored-stdio grandchild passed")`,
		)
		const controller = createReviewExecutionController({ mode: "local", worktree, networkBoundary: boundary })
		const execute = (command: string) =>
			controller.execute({ command, cwd: worktree.path, intendedCheck: "ignored-stdio process boundary" })

		const spawned = await execute("node ignored-stdio.cjs")
		expect(spawned, JSON.stringify(spawned)).toMatchObject({
			status: "passed",
			exitCode: 0,
			network: "offline",
			networkBoundary: "bwrap",
		})
		expect(spawned.output).toContain("ignored-stdio grandchild passed")

		const outsideWrite = `${root}-outside-write`
		const deniedWrite = await execute(`printf denied > ${outsideWrite}`)
		expect(deniedWrite).toMatchObject({ status: "failed", network: "offline", networkBoundary: "bwrap" })
		expect(existsSync(outsideWrite)).toBe(false)

		let requests = 0
		server = createServer((_request, response) => {
			requests++
			response.end("online")
		})
		await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve))
		const port = (server.address() as AddressInfo).port
		const fetch = `fetch("http://127.0.0.1:${port}").then(() => process.exit(0)).catch((error) => { console.error(error); process.exit(1) })`
		const network = await execute(`node -e ${JSON.stringify(fetch)}`)
		expect(network).toMatchObject({ status: "failed", network: "offline", networkBoundary: "bwrap" })
		expect(requests).toBe(0)
	}, 30_000)

	it("binds only the null device and verified Git admin exception in static Linux arguments", () => {
		const linked = linkedWorktree(root)
		worktree = linked.worktree
		const command = "git update-index --refresh"
		const args = REVIEW_NETWORK_BOUNDARY_TESTING.linuxBoundaryArguments(worktree, command)
		const binds = writableBinds(args)

		expect(args.slice(0, 8)).toEqual([
			"bwrap",
			"--unshare-net",
			"--ro-bind",
			"/",
			"/",
			"--dev-bind",
			"/dev/null",
			"/dev/null",
		])
		expect(args).not.toContain("--dev")
		expect(binds).toContainEqual(["--bind", linked.gitAdminDir, linked.gitAdminDir])
		expect(binds).not.toContainEqual(["--bind", linked.commonDir, linked.commonDir])
		expect(binds).not.toContainEqual(["--bind", join(linked.commonDir, "objects"), join(linked.commonDir, "objects")])
		expect(binds).not.toContainEqual(["--bind", linked.repository, linked.repository])
		expect(args.slice(-3)).toEqual(["/bin/sh", "-c", command])
	})

	it("keeps common metadata unwritable when consecutive Git lookups disagree", async () => {
		const linked = linkedWorktree(root)
		worktree = linked.worktree
		const fakeCommon = join(worktree.path, "fake-common")
		mkdirSync(fakeCommon)
		symlinkSync("/", join(fakeCommon, "worktrees"), "dir")
		const fakeGit = join(root, "git")
		writeFileSync(
			fakeGit,
			`#!/bin/sh\nfor option do :; done\ncase "$option" in\n--git-dir) printf '%s\\n' ${JSON.stringify(linked.commonDir)} ;;\n--git-common-dir) printf '%s\\n' ${JSON.stringify(fakeCommon)} ;;\n*) exit 1 ;;\nesac\n`,
		)
		chmodSync(fakeGit, 0o755)
		vi.stubEnv("PATH", `${dirname(fakeGit)}:${process.env.PATH ?? ""}`)

		if (boundary && boundary.kind !== "unshare-net") {
			const controller = createReviewExecutionController({ mode: "local", worktree, networkBoundary: boundary })
			const objectWrite = join(linked.commonDir, "objects", "conflicting-lookup-write.txt")
			const result = await controller.execute({
				command: `printf denied > ${objectWrite}`,
				cwd: worktree.path,
				intendedCheck: "conflicting Git lookups",
			})
			expect(result).toMatchObject({ status: "failed", network: "offline" })
			expect(existsSync(objectWrite)).toBe(false)
		}

		const binds = writableBinds(REVIEW_NETWORK_BOUNDARY_TESTING.linuxBoundaryArguments(worktree, "true"))
		expect(binds).not.toContainEqual(["--bind", linked.commonDir, linked.commonDir])
	})

	it("rejects a redirected sibling admin directory on real and static boundaries", async () => {
		const linked = linkedWorktree(root)
		worktree = linked.worktree
		const sibling = join(root, "sibling")
		git(linked.repository, "worktree", "add", "--detach", sibling, "HEAD")
		const siblingAdmin = realpathSync(resolve(sibling, git(sibling, "rev-parse", "--git-dir")))
		writeFileSync(join(worktree.path, ".git"), `gitdir: ${siblingAdmin}\n`)

		if (boundary && boundary.kind !== "unshare-net") {
			const controller = createReviewExecutionController({ mode: "local", worktree, networkBoundary: boundary })
			const siblingWrite = join(siblingAdmin, "redirected-write.txt")
			const result = await controller.execute({
				command: `printf denied > ${siblingWrite}`,
				cwd: worktree.path,
				intendedCheck: "sibling Git admin redirect",
			})
			expect(result).toMatchObject({ status: "failed", network: "offline" })
			expect(existsSync(siblingWrite)).toBe(false)
		}

		const binds = writableBinds(REVIEW_NETWORK_BOUNDARY_TESTING.linuxBoundaryArguments(worktree, "true"))
		expect(binds).toContainEqual(["--bind", linked.gitAdminDir, linked.gitAdminDir])
		expect(binds).not.toContainEqual(["--bind", siblingAdmin, siblingAdmin])
	})

	it("prefers bwrap write confinement over the network-only Linux fallback", async () => {
		const probe = vi.fn(async (_command: string) => true)
		const detected = await REVIEW_NETWORK_BOUNDARY_TESTING.detectLinuxBoundary(probe)

		expect(detected?.kind).toBe("bwrap")
		expect(detected?.wrap("node --version", worktree)).toContain("--unshare-pid")
		expect(detected?.wrap("node --version", worktree, { preparation: true })).toContain("--unshare-pid")
		expect(probe.mock.calls.map(([command]) => command)).toEqual(["bwrap", "bwrap"])
	})

	it("keeps ordinary bwrap when only its PID namespace probe fails", async () => {
		const probe = vi.fn(async (_command: string, args: readonly string[]) => !args.includes("--unshare-pid"))
		const detected = await REVIEW_NETWORK_BOUNDARY_TESTING.detectLinuxBoundary(probe)

		expect(detected?.kind).toBe("bwrap")
		const ordinary = detected?.wrap("node --version", worktree)
		expect(ordinary).toContain("bwrap")
		expect(ordinary).not.toContain("--unshare-pid")
		expect(detected?.wrap("node --version", worktree, { preparation: true })).toBe(ordinary)
		expect(probe.mock.calls.map(([command]) => command)).toEqual(["bwrap", "bwrap"])
	})

	it("falls back to unshare-net and records its boundary name", async () => {
		const probe = vi.fn(async (command: string) => command === "unshare")
		const detected = await REVIEW_NETWORK_BOUNDARY_TESTING.detectLinuxBoundary(probe)
		const command = "node --version"
		const wrapped = "unshare --net --map-root-user -- /bin/sh -c 'node --version'"

		expect(detected?.kind).toBe("unshare-net")
		expect(detected?.wrap(command, worktree)).toBe(wrapped)
		expect(probe.mock.calls.map(([name]) => name)).toEqual(["bwrap", "unshare"])

		const controller = createReviewExecutionController({ mode: "local", worktree, networkBoundary: detected })
		const commands: string[] = []
		const result = await executeReviewCommand(controller, {
			command,
			cwd: worktree.path,
			intendedCheck: "network-only fallback evidence",
			worktree,
			operations: {
				exec: async (actual) => {
					commands.push(actual)
					return { exitCode: 0 }
				},
			},
		})
		expect(commands).toHaveLength(1)
		expect(commands[0]).toContain("unshare --net --map-root-user -- /usr/bin/env -i /bin/sh -c")
		expect(commands[0]).toContain("node --version")
		expect(result).toMatchObject({ status: "passed", network: "offline", networkBoundary: "unshare-net" })
	})

	it("reports no Linux boundary only after both enforcement probes fail", async () => {
		const probe = vi.fn(async (_command: string) => false)

		expect(await REVIEW_NETWORK_BOUNDARY_TESTING.detectLinuxBoundary(probe)).toBeUndefined()
		expect(probe.mock.calls.map(([command]) => command)).toEqual(["bwrap", "unshare"])
	})
})
