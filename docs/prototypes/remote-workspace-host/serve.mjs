#!/usr/bin/env node
// Serves the floating flow selector (index.html) and the Kimchi TUI via ttyd, both on localhost only.
//   node docs/prototypes/remote-workspace-host/serve.mjs   (after `pnpm run build:binary`)
import { spawn } from "node:child_process"
import { readFileSync } from "node:fs"
import { createServer } from "node:http"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, "../../..")
const pagePort = Number(process.env.PAGE_PORT ?? 7680)
const terminalPort = Number(process.env.TERMINAL_PORT ?? 7681)
const host = "127.0.0.1"

const ttyd = spawn(
	"ttyd",
	["--interface", host, "--port", String(terminalPort), "--writable", "--url-arg", "--cwd", root, "./dist/bin/kimchi", "--plan=true"],
	{ stdio: ["ignore", "inherit", "inherit"] },
)
ttyd.on("error", (error) => {
	console.error(`Could not start ttyd (${error.message}). Install it first: brew install ttyd`)
	process.exit(1)
})
ttyd.on("exit", (code) => process.exit(code ?? 0))

const server = createServer((request, response) => {
	if (request.url?.split(/[?#]/)[0] !== "/") {
		response.writeHead(404).end("Not found")
		return
	}
	response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
	response.end(readFileSync(resolve(here, "index.html")))
})
server.listen(pagePort, host, () => {
	console.log(`Flow selector: http://localhost:${pagePort}/   (terminal: http://localhost:${terminalPort}/)`)
})

for (const signal of ["SIGINT", "SIGTERM"]) {
	process.on(signal, () => {
		ttyd.kill()
		server.close()
	})
}
