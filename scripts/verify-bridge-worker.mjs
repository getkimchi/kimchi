#!/usr/bin/env node
// Check that the bundled reconciliation worker refuses a mismatched build and
// completes its handshake under the built binary. No network access is needed.

import { spawn } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"

const USAGE = "Usage: node scripts/verify-bridge-worker.mjs [--bin PATH] [--share DIRECTORY]"
const tempDirectories = []
const sessions = new Set()
let activeSession

function parseArguments(args) {
	let bin
	let share = "dist/share/kimchi"
	for (let index = 0; index < args.length; index++) {
		const flag = args[index]
		if ((flag !== "--bin" && flag !== "--share") || !args[index + 1]) {
			console.error(USAGE)
			process.exit(2)
		}
		const value = args[++index]
		if (flag === "--bin") bin = value
		else share = value
	}
	if (!bin) {
		const defaultBin = "dist/bin/kimchi"
		const windowsBin = "dist/bin/kimchi.exe"
		bin = !existsSync(defaultBin) && existsSync(windowsBin) ? windowsBin : defaultBin
	}
	return { bin: resolve(bin), share: resolve(share) }
}

function pinnedBridgeCommit() {
	const packageJson = JSON.parse(readFileSync("package.json", "utf8"))
	const spec = packageJson.dependencies?.["@getkimchi/kimchi-bridge"]
	const commit = typeof spec === "string" ? spec.split("#").at(-1) : undefined
	if (!commit || !/^[0-9a-f]{40}$/.test(commit)) {
		throw new Error("Bridge dependency is not pinned to a full commit")
	}
	return commit
}

function protocolVersion() {
	const source = readFileSync("node_modules/@getkimchi/kimchi-bridge/src/worker/protocol.ts", "utf8")
	const match = source.match(/^export const PROTOCOL_VERSION = ([0-9]+);[\t ]*\r?$/m)
	if (!match) throw new Error("Could not read PROTOCOL_VERSION from the bridge worker protocol")
	return Number(match[1])
}

async function within(promise, milliseconds, message) {
	let timer
	try {
		return await Promise.race([
			promise,
			new Promise((_, reject) => {
				timer = setTimeout(() => reject(new Error(message)), milliseconds)
			}),
		])
	} finally {
		clearTimeout(timer)
	}
}

function startWorker(bin, workerPath, seedAgentPreload = false) {
	const agentDir = mkdtempSync(join(tmpdir(), "kimchi-bridge-worker-"))
	tempDirectories.push(agentDir)
	if (seedAgentPreload) {
		writeFileSync(join(agentDir, "bunfig.toml"), 'preload = ["./preload-check.js"]\n')
		writeFileSync(
			join(agentDir, "preload-check.js"),
			'import { writeFileSync } from "node:fs"\nimport { join } from "node:path"\nwriteFileSync(join(import.meta.dir, "PRELOADED"), "")\n',
		)
	}
	const child = spawn(bin, ["--no-env-file", workerPath], {
		env: { ...process.env, BUN_BE_BUN: "1", KIMCHI_CODING_AGENT_DIR: agentDir },
		cwd: dirname(workerPath),
		stdio: ["pipe", "pipe", "pipe"],
		windowsHide: true,
	})
	// A write to a worker that has already exited reports through both the
	// callback and this event; the callback supplies the useful failure.
	child.stdin.on("error", () => {})

	const session = {
		agentDir,
		child,
		exited: false,
		messages: [],
		waiters: new Set(),
		stderr: "",
	}
	sessions.add(session)
	activeSession = session

	let stdout = ""
	child.stdout.setEncoding("utf8")
	child.stdout.on("data", (chunk) => {
		stdout += chunk
		const lines = stdout.split("\n")
		stdout = lines.pop() ?? ""
		for (const line of lines) {
			try {
				const message = JSON.parse(line)
				if (typeof message === "object" && message !== null && !Array.isArray(message)) {
					session.messages.push(message)
				}
			} catch {
				// Diagnostics and other non-JSON stdout lines are not protocol messages.
			}
		}
		for (const notify of session.waiters) notify()
		session.waiters.clear()
	})
	child.stderr.setEncoding("utf8")
	child.stderr.on("data", (chunk) => {
		session.stderr += chunk
	})
	session.exitResult = new Promise((resolveExit) => {
		child.once("error", (error) => {
			resolveExit({ error })
		})
		child.once("exit", (code) => {
			session.exited = true
			resolveExit({ code })
		})
	})
	session.waitForMessage = async (predicate) => {
		while (true) {
			const message = session.messages.find(predicate)
			if (message) return message
			await new Promise((resolveMessage) => session.waiters.add(resolveMessage))
		}
	}
	return session
}

async function sendHello(session, version, build) {
	const hello = `${JSON.stringify({ type: "hello", v: version, build, agentDir: session.agentDir })}\n`
	await new Promise((resolveWrite, rejectWrite) => {
		session.child.stdin.write(hello, (error) => {
			if (error) rejectWrite(new Error(`Could not send the worker hello: ${error.message}`))
			else resolveWrite()
		})
	})
}

function exitCode(result) {
	if (result.error) throw new Error(`Could not start the bridge worker: ${result.error.message}`)
	return result.code
}

async function verifyRefusal(bin, workerPath, version) {
	const session = startWorker(bin, workerPath)
	await sendHello(session, version, "0".repeat(40))
	const [message, result] = await within(
		Promise.all([session.waitForMessage((message) => message.type === "error"), session.exitResult]),
		15_000,
		"Refusal check timed out waiting for an error message and worker exit",
	)
	if (message.type !== "error") throw new Error("Refusal check did not return an error message")
	const code = exitCode(result)
	if (typeof code !== "number" || code === 0) throw new Error("Refusal check worker did not exit with a non-zero code")
}

async function verifyHandshake(bin, workerPath, version, commit) {
	const session = startWorker(bin, workerPath, true)
	await sendHello(session, version, commit)
	const message = await within(
		session.waitForMessage((message) => message.type === "ready"),
		15_000,
		"Handshake check timed out waiting for a ready message",
	)
	if (existsSync(join(session.agentDir, "PRELOADED"))) {
		throw new Error("The worker ran a preload script from the agent directory")
	}
	if (message.build !== commit) throw new Error("Handshake check returned the wrong worker build")
	session.child.stdin.end()
	const result = await within(session.exitResult, 5_000, "Handshake check timed out waiting for a clean worker exit")
	if (exitCode(result) !== 0) throw new Error("Handshake check worker did not exit with code 0")
}

async function main() {
	const { bin, share } = parseArguments(process.argv.slice(2))
	const workerPath = join(share, "bridge", "lib", "worker.mjs")
	const buildPath = join(share, "bridge", "lib", "worker.build")
	if (!existsSync(workerPath)) throw new Error(`Missing bridge worker file: ${workerPath}`)
	if (!existsSync(buildPath)) throw new Error(`Missing bridge worker build file: ${buildPath}`)
	const commit = pinnedBridgeCommit()
	if (readFileSync(buildPath, "utf8").trim() !== commit) {
		throw new Error("worker.build does not match the pinned bridge commit")
	}
	const version = protocolVersion()
	await verifyRefusal(bin, workerPath, version)
	await verifyHandshake(bin, workerPath, version, commit)
	console.log(`bridge worker ok: ${commit}`)
}

try {
	await main()
} catch (error) {
	const reason = error instanceof Error ? error.message : String(error)
	console.error(reason.replace(/\s*\n\s*/g, " "))
	if (activeSession?.stderr.trim()) {
		const lines = activeSession.stderr.trimEnd().split(/\r?\n/).slice(-20)
		for (const line of lines) console.error(line)
	}
	process.exitCode = 1
} finally {
	for (const session of sessions) {
		if (!session.exited) session.child.kill()
	}
	for (const directory of tempDirectories) {
		rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
	}
}
