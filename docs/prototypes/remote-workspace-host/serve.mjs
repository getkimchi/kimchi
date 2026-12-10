#!/usr/bin/env node
// Browser host for the Remote Workspace prototype (localhost only).
//
//   node docs/prototypes/remote-workspace-host/serve.mjs     (after `pnpm run build:binary`)
//
// What runs:
//   - a REAL bash shell in a PTY, served by ttyd (xterm.js in the browser) with `kimchi` on PATH;
//   - a sandbox preferences file that this shell's kimchi reads/writes (KIMCHI_REMOTE_PROTOTYPE_PREFS)
//     a mock-account file saying whether the user has any Remote Workspace yet (KIMCHI_REMOTE_PROTOTYPE_ACCOUNT),
//     a mock-folder file saying whether the current folder is a git repo (KIMCHI_REMOTE_PROTOTYPE_FOLDER),
//     a start-folder file choosing project folder or workspace home (KIMCHI_REMOTE_PROTOTYPE_STARTFOLDER),
//     a connectors file saying whether OAuth apps exist under Connectors (KIMCHI_REMOTE_PROTOTYPE_CONNECTORS),
//     a git-auth file saying whether GitHub/GitLab are already connected (KIMCHI_REMOTE_PROTOTYPE_GIT_AUTH),
//     and a UX version file (KIMCHI_REMOTE_PROTOTYPE_UX) selecting V1 vs V2;
//     so your real ~/.config/kimchi preferences are never touched;
//   - the sidebar page, which edits that same file through /api/preferences (live, both directions)
//     and switches V1/V2 via /api/ux (separate saved defaults per version).
//
// Security: the shell is a full shell, so it is never exposed on a TCP port. ttyd listens on a private
// Unix socket and is reachable only through this server's /term proxy, which also rejects requests whose
// Host/Origin are not this page (ttyd additionally runs with --check-origin).
import { spawn } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { createServer, request as httpRequest } from "node:http"
import { connect } from "node:net"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, "../../..")
const binary = join(root, "dist/bin/kimchi")
const pagePort = Number(process.env.PAGE_PORT ?? 7680)
const host = "127.0.0.1"
const allowedHosts = new Set([`localhost:${pagePort}`, `127.0.0.1:${pagePort}`])

if (!existsSync(binary)) {
	console.error("dist/bin/kimchi not found. Build it first: pnpm run build:binary")
	process.exit(1)
}

// ---- sandbox: temp dir with prefs file, a `kimchi` wrapper on PATH, and a bash rc ----
const sandbox = mkdtempSync(join(tmpdir(), "kimchi-host-"))
chmodSync(sandbox, 0o700)
const prefsFile = join(sandbox, "preferences.json")
const accountFile = join(sandbox, "account.json")
const folderFile = join(sandbox, "folder.json")
const startFolderFile = join(sandbox, "startfolder.json")
const connectorsFile = join(sandbox, "connectors.json")
const gitAuthFile = join(sandbox, "git-auth.json")
const uxFile = join(sandbox, "ux.json")
const socketPath = join(sandbox, "term.sock")
const binDir = join(sandbox, "bin")
mkdirSync(binDir)
writeFileSync(join(binDir, "kimchi"), `#!/bin/sh\nexec ${JSON.stringify(binary)} "$@"\n`, { mode: 0o755 })
writeFileSync(
	join(sandbox, "bashrc"),
	[
		`export PATH=${JSON.stringify(binDir)}:$PATH`,
		`cd ${JSON.stringify(root)}`,
		`export PS1='\\[\\e[38;5;208m\\]$\\[\\e[0m\\] '`,
		`export BASH_SILENCE_DEPRECATION_WARNING=1`,
		`printf '\\033[2mPrototype shell. Try: kimchi   /remote-workspaces\\033[0m\\n'`,
		"",
	].join("\n"),
)

// ---- version-scoped defaults: V1 and V2 keep separate remembered state ----
const LOCATIONS = new Set(["ask", "local", "remote"])
const VERSIONS = new Set(["v1", "v2"])

function defaultBundle(_version) {
	return {
		preferences: {
			startLocation: "local",
			defaultWorkspace: undefined,
		},
		account: { workspaces: "one" },
		folder: { folder: "git" },
		startFolder: { startFolder: "project" },
		connectors: { connectors: "configured" },
		gitAuth: { gitAuth: "connected" },
	}
}

/** @type {"v1" | "v2"} */
let activeVersion = "v1"
/** @type {Record<"v1" | "v2", ReturnType<typeof defaultBundle>>} */
const bundles = {
	v1: defaultBundle("v1"),
	v2: defaultBundle("v2"),
}

function clonePrefs(prefs) {
	return {
		startLocation: LOCATIONS.has(prefs?.startLocation) ? prefs.startLocation : "ask",
		defaultWorkspace:
			prefs?.defaultWorkspace &&
			typeof prefs.defaultWorkspace.workspaceName === "string" &&
			typeof prefs.defaultWorkspace.templateName === "string"
				? {
						workspaceName: prefs.defaultWorkspace.workspaceName,
						templateName: prefs.defaultWorkspace.templateName,
						pinned: prefs.defaultWorkspace.pinned !== false,
					}
				: undefined,
	}
}

function normalizeAccount(next) {
	const value = next?.workspaces
	return {
		workspaces: value === "none" ? "none" : value === "many" || value === "some" ? "many" : "one",
	}
}

function normalizeFolder(next) {
	return { folder: next?.folder === "not-git" ? "not-git" : "git" }
}

function normalizeStartFolder(next) {
	return { startFolder: next?.startFolder === "home" ? "home" : "project" }
}

function normalizeConnectors(next) {
	return { connectors: next?.connectors === "none" ? "none" : "configured" }
}

function normalizeGitAuth(next) {
	return { gitAuth: next?.gitAuth === "disconnected" ? "disconnected" : "connected" }
}

function atomicWrite(path, value) {
	writeFileSync(`${path}.tmp`, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
	renameSync(`${path}.tmp`, path)
}

function writeActiveFiles() {
	const bundle = bundles[activeVersion]
	// V2 never asks Local/Remote — keep the on-disk prefs forced to local so a stray ask can't leak.
	const preferences =
		activeVersion === "v2"
			? { ...clonePrefs(bundle.preferences), startLocation: "local" }
			: clonePrefs(bundle.preferences)
	bundle.preferences = preferences
	atomicWrite(prefsFile, preferences)
	atomicWrite(accountFile, bundle.account)
	atomicWrite(folderFile, bundle.folder)
	atomicWrite(startFolderFile, bundle.startFolder)
	atomicWrite(connectorsFile, bundle.connectors)
	atomicWrite(gitAuthFile, bundle.gitAuth)
	atomicWrite(uxFile, { version: activeVersion })
}

function syncBundleFromDisk() {
	const bundle = bundles[activeVersion]
	try {
		const raw = JSON.parse(readFileSync(prefsFile, "utf8"))
		bundle.preferences = clonePrefs(raw)
		if (activeVersion === "v2") bundle.preferences.startLocation = "local"
	} catch {
		/* keep in-memory */
	}
	try {
		bundle.account = normalizeAccount(JSON.parse(readFileSync(accountFile, "utf8")))
	} catch {
		/* keep in-memory */
	}
	try {
		bundle.folder = normalizeFolder(JSON.parse(readFileSync(folderFile, "utf8")))
	} catch {
		/* keep in-memory */
	}
	try {
		bundle.startFolder = normalizeStartFolder(JSON.parse(readFileSync(startFolderFile, "utf8")))
	} catch {
		/* keep in-memory */
	}
	try {
		bundle.connectors = normalizeConnectors(JSON.parse(readFileSync(connectorsFile, "utf8")))
	} catch {
		/* keep in-memory */
	}
	try {
		bundle.gitAuth = normalizeGitAuth(JSON.parse(readFileSync(gitAuthFile, "utf8")))
	} catch {
		/* keep in-memory */
	}
}

function snapshot() {
	syncBundleFromDisk()
	const bundle = bundles[activeVersion]
	return {
		version: activeVersion,
		preferences: clonePrefs(bundle.preferences),
		account: { ...bundle.account },
		folder: { ...bundle.folder },
		startFolder: { ...bundle.startFolder },
		connectors: { ...bundle.connectors },
		gitAuth: { ...bundle.gitAuth },
	}
}

function readPreferences() {
	syncBundleFromDisk()
	return clonePrefs(bundles[activeVersion].preferences)
}
function writePreferences(next) {
	const clean = clonePrefs(next)
	if (activeVersion === "v2") clean.startLocation = "local"
	bundles[activeVersion].preferences = clean
	writeActiveFiles()
	return clonePrefs(bundles[activeVersion].preferences)
}

function readAccount() {
	syncBundleFromDisk()
	return { ...bundles[activeVersion].account }
}
function writeAccount(next) {
	bundles[activeVersion].account = normalizeAccount(next)
	writeActiveFiles()
	return { ...bundles[activeVersion].account }
}

function readFolder() {
	syncBundleFromDisk()
	return { ...bundles[activeVersion].folder }
}
function writeFolder(next) {
	bundles[activeVersion].folder = normalizeFolder(next)
	writeActiveFiles()
	return { ...bundles[activeVersion].folder }
}

function readStartFolder() {
	syncBundleFromDisk()
	return { ...bundles[activeVersion].startFolder }
}
function writeStartFolder(next) {
	bundles[activeVersion].startFolder = normalizeStartFolder(next)
	writeActiveFiles()
	return { ...bundles[activeVersion].startFolder }
}

function readConnectors() {
	syncBundleFromDisk()
	return { ...bundles[activeVersion].connectors }
}
function writeConnectors(next) {
	bundles[activeVersion].connectors = normalizeConnectors(next)
	writeActiveFiles()
	return { ...bundles[activeVersion].connectors }
}

function readGitAuth() {
	syncBundleFromDisk()
	return { ...bundles[activeVersion].gitAuth }
}
function writeGitAuth(next) {
	bundles[activeVersion].gitAuth = normalizeGitAuth(next)
	writeActiveFiles()
	return { ...bundles[activeVersion].gitAuth }
}

function readUx() {
	return snapshot()
}
function writeUx(next) {
	const version = next?.version === "v2" ? "v2" : "v1"
	if (!VERSIONS.has(version)) return snapshot()
	syncBundleFromDisk()
	activeVersion = version
	writeActiveFiles()
	return snapshot()
}

writeActiveFiles()

// ---- the terminal: a real shell behind ttyd on a private Unix socket ----
const ttyd = spawn(
	"ttyd",
	[
		"--interface",
		socketPath,
		"--writable",
		"--check-origin",
		"--base-path",
		"/term",
		"--cwd",
		root,
		"bash",
		"--noprofile",
		"--rcfile",
		join(sandbox, "bashrc"),
		"-i",
	],
	{
		stdio: ["ignore", "ignore", "inherit"],
		env: {
			...process.env,
			KIMCHI_REMOTE_PROTOTYPE_PREFS: prefsFile,
			KIMCHI_REMOTE_PROTOTYPE_ACCOUNT: accountFile,
			KIMCHI_REMOTE_PROTOTYPE_FOLDER: folderFile,
			KIMCHI_REMOTE_PROTOTYPE_STARTFOLDER: startFolderFile,
			KIMCHI_REMOTE_PROTOTYPE_CONNECTORS: connectorsFile,
			KIMCHI_REMOTE_PROTOTYPE_GIT_AUTH: gitAuthFile,
			KIMCHI_REMOTE_PROTOTYPE_UX: uxFile,
		},
	},
)
ttyd.on("error", (error) => {
	console.error(`Could not start ttyd (${error.message}). Install it first: brew install ttyd`)
	cleanup(1)
})
ttyd.on("exit", (code) => cleanup(code ?? 0))

// ---- server ----
function hostAllowed(request) {
	return allowedHosts.has(request.headers.host ?? "")
}
function originAllowed(request) {
	const origin = request.headers.origin
	return origin === undefined || allowedHosts.has(origin.replace(/^https?:\/\//, ""))
}
function readBody(request) {
	return new Promise((resolveBody, reject) => {
		let data = ""
		request.on("data", (chunk) => {
			data += chunk
			if (data.length > 10_000) request.destroy()
		})
		request.on("end", () => resolveBody(data))
		request.on("error", reject)
	})
}

const server = createServer(async (request, response) => {
	if (!hostAllowed(request) || !originAllowed(request)) {
		response.writeHead(403).end("Forbidden")
		return
	}
	const path = request.url?.split(/[?#]/)[0] ?? "/"

	if (path === "/") {
		response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" })
		response.end(readFileSync(resolve(here, "index.html")))
		return
	}
	const resource = {
		"/api/preferences": [readPreferences, writePreferences],
		"/api/account": [readAccount, writeAccount],
		"/api/folder": [readFolder, writeFolder],
		"/api/startfolder": [readStartFolder, writeStartFolder],
		"/api/connectors": [readConnectors, writeConnectors],
		"/api/git-auth": [readGitAuth, writeGitAuth],
		"/api/ux": [readUx, writeUx],
	}[path]
	if (resource) {
		const [read, write] = resource
		if (request.method === "GET") {
			response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" })
			response.end(JSON.stringify(read()))
			return
		}
		if (request.method === "POST" && request.headers["content-type"]?.startsWith("application/json")) {
			try {
				const saved = write(JSON.parse(await readBody(request)))
				response.writeHead(200, { "content-type": "application/json" })
				response.end(JSON.stringify(saved))
			} catch {
				response.writeHead(400).end("Bad request")
			}
			return
		}
		response.writeHead(405).end("Method not allowed")
		return
	}
	if (path.startsWith("/term")) {
		const upstream = httpRequest(
			{ socketPath, path: request.url, method: request.method, headers: request.headers },
			(upstreamResponse) => {
				response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers)
				upstreamResponse.pipe(response)
			},
		)
		upstream.on("error", () => response.writeHead(502).end("Terminal unavailable"))
		request.pipe(upstream)
		return
	}
	response.writeHead(404).end("Not found")
})

// WebSocket upgrade for the terminal: replay the handshake to ttyd, then pipe bytes both ways.
server.on("upgrade", (request, socket, head) => {
	if (!hostAllowed(request) || !originAllowed(request) || !request.url?.startsWith("/term/")) {
		socket.destroy()
		return
	}
	const upstream = connect(socketPath, () => {
		const headers = request.rawHeaders.reduce((lines, value, index) => {
			return index % 2 === 0 ? `${lines}${value}: ` : `${lines}${value}\r\n`
		}, "")
		upstream.write(`${request.method} ${request.url} HTTP/1.1\r\n${headers}\r\n`)
		if (head.length) upstream.write(head)
		upstream.pipe(socket)
		socket.pipe(upstream)
	})
	upstream.on("error", () => socket.destroy())
	socket.on("error", () => upstream.destroy())
	socket.on("close", () => upstream.destroy())
})

server.listen(pagePort, host, () => {
	console.log(`Prototype: http://localhost:${pagePort}/`)
	console.log(`Sandbox preferences (not your real config): ${prefsFile}`)
	console.log(`UX version file: ${uxFile}`)
})

let cleaning = false
function cleanup(code) {
	if (cleaning) return
	cleaning = true
	ttyd.kill()
	server.close()
	rmSync(sandbox, { recursive: true, force: true })
	process.exit(code)
}
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => cleanup(0))
