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
//     and a start-folder file choosing project folder or workspace home (KIMCHI_REMOTE_PROTOTYPE_STARTFOLDER),
//     so your real ~/.config/kimchi preferences are never touched;
//   - the sidebar page, which edits that same file through /api/preferences (live, both directions).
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
		`printf '\\033[2mPrototype shell. Try: kimchi   kimchi --remote   kimchi --local\\033[0m\\n'`,
		"",
	].join("\n"),
)

// ---- preferences (same schema as src/extensions/remote-workspace-prototype-preferences.ts) ----
const LOCATIONS = new Set(["ask", "local", "remote"])
function readPreferences() {
	try {
		const raw = JSON.parse(readFileSync(prefsFile, "utf8"))
		const target = raw.defaultWorkspace
		return {
			startLocation: LOCATIONS.has(raw.startLocation) ? raw.startLocation : "ask",
			defaultWorkspace:
				target && typeof target.workspaceName === "string" && typeof target.templateName === "string"
					? { workspaceName: target.workspaceName, templateName: target.templateName, pinned: target.pinned !== false }
					: undefined,
		}
	} catch {
		return { startLocation: "ask", defaultWorkspace: undefined }
	}
}
function writePreferences(next) {
	const clean = {
		startLocation: LOCATIONS.has(next?.startLocation) ? next.startLocation : "ask",
		defaultWorkspace:
			next?.defaultWorkspace &&
			typeof next.defaultWorkspace.workspaceName === "string" &&
			typeof next.defaultWorkspace.templateName === "string"
				? { ...next.defaultWorkspace, pinned: true }
				: undefined,
	}
	writeFileSync(`${prefsFile}.tmp`, `${JSON.stringify(clean, null, 2)}\n`, { mode: 0o600 })
	// rename keeps readers (the kimchi process) from ever seeing a half-written file
	renameSync(`${prefsFile}.tmp`, prefsFile)
	return clean
}
writePreferences({ startLocation: "ask" })

// ---- mock account: does this user already have a Remote Workspace? (read by kimchi via KIMCHI_REMOTE_PROTOTYPE_ACCOUNT) ----
function readAccount() {
	try {
		const value = JSON.parse(readFileSync(accountFile, "utf8")).workspaces
		return { workspaces: value === "none" || value === "many" ? value : "one" }
	} catch {
		return { workspaces: "one" }
	}
}
function writeAccount(next) {
	const clean = { workspaces: next?.workspaces === "none" || next?.workspaces === "many" ? next.workspaces : "one" }
	writeFileSync(`${accountFile}.tmp`, `${JSON.stringify(clean)}\n`, { mode: 0o600 })
	renameSync(`${accountFile}.tmp`, accountFile)
	return clean
}
writeAccount({ workspaces: "one" })

// ---- mock folder: pretend the folder Kimchi starts in is, or is not, a git repo (read via KIMCHI_REMOTE_PROTOTYPE_FOLDER) ----
// Defaults to "git" so the branch question shows; the host starts in this repo's folder, which has no remote of its own.
function readFolder() {
	try {
		return { folder: JSON.parse(readFileSync(folderFile, "utf8")).folder === "not-git" ? "not-git" : "git" }
	} catch {
		return { folder: "git" }
	}
}
function writeFolder(next) {
	const clean = { folder: next?.folder === "not-git" ? "not-git" : "git" }
	writeFileSync(`${folderFile}.tmp`, `${JSON.stringify(clean)}\n`, { mode: 0o600 })
	renameSync(`${folderFile}.tmp`, folderFile)
	return clean
}
writeFolder({ folder: "git" })

// ---- where a Remote session starts: the project folder (cd'd in) or the workspace home (KIMCHI_REMOTE_PROTOTYPE_STARTFOLDER) ----
function readStartFolder() {
	try {
		return { startFolder: JSON.parse(readFileSync(startFolderFile, "utf8")).startFolder === "home" ? "home" : "project" }
	} catch {
		return { startFolder: "project" }
	}
}
function writeStartFolder(next) {
	const clean = { startFolder: next?.startFolder === "home" ? "home" : "project" }
	writeFileSync(`${startFolderFile}.tmp`, `${JSON.stringify(clean)}\n`, { mode: 0o600 })
	renameSync(`${startFolderFile}.tmp`, startFolderFile)
	return clean
}
writeStartFolder({ startFolder: "project" })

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
		env: { ...process.env, KIMCHI_REMOTE_PROTOTYPE_PREFS: prefsFile, KIMCHI_REMOTE_PROTOTYPE_ACCOUNT: accountFile, KIMCHI_REMOTE_PROTOTYPE_FOLDER: folderFile, KIMCHI_REMOTE_PROTOTYPE_STARTFOLDER: startFolderFile },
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
