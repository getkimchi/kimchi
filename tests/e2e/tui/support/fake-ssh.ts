// A fake `ssh` on PATH for the /remote-workspace e2e tests. kimchi spawns
// `ssh` by name, so a script earlier on PATH stands in for the workspace:
// it answers the prepare, list, create, has-session and kill calls from a
// JSON state file, and an interactive attach shows one line (plus the notice
// kimchi asked the remote side to show) until Ctrl+\.

import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { delimiter, join } from "node:path"

export interface FakeSshSession {
	name: string
	/** Default /home/sandbox. */
	cwd?: string
	/** A client is attached (the row shows Active). */
	attached?: boolean
}

export interface FakeSshState {
	/** `tmux -V` output, or null when the workspace has no tmux. */
	tmux: string | null
	/** Default true. */
	kimchi?: boolean
	sessions?: FakeSshSession[]
}

export interface FakeSshFileState {
	tmux: string | null
	kimchi: boolean
	sessions: Required<FakeSshSession>[]
	/** Every remote command, in order. */
	log: string[]
}

export interface FakeSsh {
	env: { PATH: string; KIMCHI_FAKE_SSH_STATE: string }
	read(): FakeSshFileState
}

// Plain JavaScript: it runs under the system node, outside the test's transpiler.
const SCRIPT = String.raw`#!/usr/bin/env node
const fs = require("node:fs")
const statePath = process.env.KIMCHI_FAKE_SSH_STATE
const load = () => JSON.parse(fs.readFileSync(statePath, "utf-8"))
const save = (s) => fs.writeFileSync(statePath, JSON.stringify(s, null, 2))

// Options that take a value; everything else starting with "-" is a flag.
const WITH_VALUE = new Set(["-o", "-p", "-i", "-l", "-F", "-E", "-J", "-L", "-R", "-D", "-b", "-c", "-e", "-m", "-O", "-Q", "-S", "-W", "-w", "-B", "-I"])
const argv = process.argv.slice(2)
let i = 0
while (i < argv.length) {
	const a = argv[i]
	if (a === "--") break
	if (!a.startsWith("-")) break
	i += WITH_VALUE.has(a) ? 2 : 1
}
if (argv[i] === "--") i++
i++ // the destination
if (argv[i] === "--") i++
const command = argv.slice(i).join(" ")

const state = load()
state.log.push(command)
save(state)

const nameOf = (re) => (re.exec(command) || [])[1]
const done = (code, out) => {
	if (out) process.stdout.write(out)
	process.exit(code)
}

if (command === "bash -s") {
	process.stdin.resume()
	process.stdin.on("data", () => {})
	process.stdin.on("end", () => {
		done(0, [
			"tmux=" + (state.tmux || "none"),
			"kimchi=" + (state.kimchi ? "/usr/local/bin/kimchi" : "none"),
			"clone=none",
			"cwd=/home/sandbox",
			"",
		].join("\n"))
	})
} else if (command.startsWith("rsync")) {
	process.stderr.write("fake ssh: no rsync here\n")
	done(1)
} else if (command.includes(" attach-session ") || command.includes("exec bash -lc")) {
	const name = nameOf(/attach-session -t '=([a-z0-9-]+)'/) || "plain"
	const mark = (attached) => {
		const s = load()
		for (const session of s.sessions) if (session.name === name) session.attached = attached
		save(s)
	}
	mark(true)
	process.stdout.write("FAKE REMOTE KIMCHI " + name + "\r\n")
	// The notice kimchi asks the remote side to show: tmux display-message, or printf before plain kimchi.
	const quoted = /display-message -d \d+ '((?:[^']|'\\'')*)'$/.exec(command) || /^printf '%s\\n\\n' '((?:[^']|'\\'')*)';/.exec(command)
	if (quoted) process.stdout.write("FAKE NOTICE " + quoted[1].replace(/'\\''/g, "'") + "\r\n")
	if (process.stdin.isTTY) process.stdin.setRawMode(true)
	process.stdin.resume()
	process.stdin.on("data", (chunk) => {
		if (chunk.includes(0x1c) || chunk.includes(0x04)) {
			mark(false)
			done(0)
		}
	})
} else if (command.includes(" list-sessions ")) {
	if (!state.tmux) done(0, "tmux=none\n")
	const now = Math.floor(Date.now() / 1000)
	const rows = state.sessions.map((s) => [s.name, now - 120, now - 60, s.attached ? 1 : 0, s.cwd].join("\t"))
	done(0, ["tmux=" + state.tmux, ...rows, ""].join("\n"))
} else if (command.includes(" new-session ")) {
	const name = nameOf(/new-session -d -s '([a-z0-9-]+)'/)
	const cwd = nameOf(/ -c '([^']*)'/) || "/home/sandbox"
	state.sessions.push({ name, cwd, attached: false })
	save(state)
	done(0)
} else if (command.includes(" has-session ")) {
	const name = nameOf(/has-session -t '=([a-z0-9-]+)'/)
	done(state.sessions.some((s) => s.name === name) ? 0 : 1)
} else if (command.includes(" kill-session ")) {
	const name = nameOf(/kill-session -t '=([a-z0-9-]+)'/)
	state.sessions = state.sessions.filter((s) => s.name !== name)
	save(state)
	done(0)
} else {
	done(0)
}
`

/** Writes `ssh` into `<homeDir>/bin`; put `env` into the kimchi process through seedHome. */
export function installFakeSsh(homeDir: string, initial: FakeSshState): FakeSsh {
	const binDir = join(homeDir, "bin")
	mkdirSync(binDir, { recursive: true })
	const scriptPath = join(binDir, "ssh")
	writeFileSync(scriptPath, SCRIPT)
	chmodSync(scriptPath, 0o755)

	const statePath = join(homeDir, "fake-ssh-state.json")
	const state: FakeSshFileState = {
		tmux: initial.tmux,
		kimchi: initial.kimchi ?? true,
		sessions: (initial.sessions ?? []).map((s) => ({
			name: s.name,
			cwd: s.cwd ?? "/home/sandbox",
			attached: s.attached ?? false,
		})),
		log: [],
	}
	writeFileSync(statePath, JSON.stringify(state, null, 2))

	return {
		env: { PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`, KIMCHI_FAKE_SSH_STATE: statePath },
		read: () => JSON.parse(readFileSync(statePath, "utf-8")) as FakeSshFileState,
	}
}
