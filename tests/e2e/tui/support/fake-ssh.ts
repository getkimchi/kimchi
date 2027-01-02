// A fake `ssh` on PATH for the /remote-workspace e2e tests. kimchi spawns
// `ssh` by name, so a script earlier on PATH stands in for the workspace:
// it answers the prepare, list, create, has-session and kill calls, and
// kimchi's ACP session list, from a
// JSON state file, and an interactive attach shows one line (plus the notice
// kimchi asked the remote side to show) until Ctrl+\. A raw shell shows its
// own line until `exit` or Ctrl-D.

import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { delimiter, join } from "node:path"

export interface FakeSshSession {
	name: string
	/** Default /home/sandbox. */
	cwd?: string
	/** A client is attached (the row shows Active). */
	attached?: boolean
	/** The id of the chat it runs. Without one, kimchi cannot link the two. */
	chatId?: string
}

export interface FakeSshChat {
	id: string
	title?: string
	/** Default /home/sandbox. */
	cwd?: string
	updatedAt?: string
}

export interface FakeSshState {
	/** `tmux -V` output, or null when the workspace has no tmux. */
	tmux: string | null
	/** Default true. */
	kimchi?: boolean
	sessions?: FakeSshSession[]
	/** What kimchi's ACP session list gives. */
	chats?: FakeSshChat[]
	chatsFail?: boolean
	chatsDelayMs?: number
	/** The chat list does not answer until the test sets this to false. */
	chatsHeld?: boolean
	/** How long every tmux session list takes. */
	listDelayMs?: number
	/** Accept rsync copies into a fake remote root (see `remoteRoot`). Default false: rsync fails. */
	rsync?: boolean
}

export interface FakeSshFileState {
	tmux: string | null
	kimchi: boolean
	sessions: (Required<Omit<FakeSshSession, "chatId">> & { chatId?: string })[]
	chats: FakeSshChat[]
	chatsFail: boolean
	chatsDelayMs: number
	chatsHeld: boolean
	listDelayMs: number
	rsync: boolean
	/** Every remote command, in order. */
	log: string[]
}

export interface FakeSsh {
	env: { PATH: string; KIMCHI_FAKE_SSH_STATE: string }
	/** Where an accepted rsync writes: a remote path maps to `<remoteRoot><path>`. */
	remoteRoot: string
	read(): FakeSshFileState
	/** Change the state; the next ssh call sees it. */
	update(change: (state: Omit<FakeSshFileState, "log">) => void): void
}

// Plain JavaScript: it runs under the system node, outside the test's transpiler.
const SCRIPT = String.raw`#!/usr/bin/env node
const fs = require("node:fs")
const statePath = process.env.KIMCHI_FAKE_SSH_STATE
const load = () => JSON.parse(fs.readFileSync(statePath, "utf-8"))
// kimchi runs several ssh at once, so a reader must never see half a file.
const save = (s) => {
	const tmp = statePath + "." + process.pid
	fs.writeFileSync(tmp, JSON.stringify(s, null, 2))
	fs.renameSync(tmp, statePath)
}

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
fs.appendFileSync(statePath + ".log", JSON.stringify(command) + "\n")

const nameOf = (re) => (re.exec(command) || [])[1]
const done = (code, out) => {
	if (out) process.stdout.write(out)
	process.exit(code)
}

if (command === "") {
	process.stdout.write("FAKE REMOTE SHELL\r\n")
	if (process.stdin.isTTY) process.stdin.setRawMode(true)
	process.stdin.resume()
	let input = ""
	process.stdin.on("data", (chunk) => {
		input = (input + chunk.toString()).slice(-16)
		if (chunk.includes(0x04) || input.endsWith("exit\r") || input.endsWith("exit\n")) done(0)
	})
} else if (command === "bash -s") {
	let script = ""
	process.stdin.on("data", (chunk) => {
		script += chunk
	})
	process.stdin.on("end", () => {
		const wanted = (/sessions\/\*\/\*_([0-9a-f-]+)\.jsonl/.exec(script) || [])[1]
		if (wanted) {
			const chat = state.chats.find((c) => c.id === wanted)
			if (!chat) done(0, "cwd=/home/sandbox\n")
			done(0, "path=/home/sandbox/.config/kimchi/harness/sessions/--x--/2026_" + wanted + ".jsonl\ncwd=" + (chat.cwd || "/home/sandbox") + "\n")
		}
		done(0, [
			"tmux=" + (state.tmux || "none"),
			"kimchi=" + (state.kimchi ? "/usr/local/bin/kimchi" : "none"),
			"clone=none",
			"cwd=/home/sandbox",
			"",
		].join("\n"))
	})
} else if (command.includes("--mode acp")) {
	process.stdout.write("Welcome to the workspace\n")
	const reply = (id, body) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, ...body }) + "\n")
	const lines = require("node:readline").createInterface({ input: process.stdin })
	lines.on("line", (line) => {
		const message = JSON.parse(line)
		if (message.method === "initialize") reply(message.id, { result: { protocolVersion: 1 } })
		else if (message.method === "session/list") {
			const answer = () => {
				if (load().chatsHeld) return setTimeout(answer, 50)
				if (state.chatsFail) reply(message.id, { error: { code: -32603, message: "no such store" } })
				else reply(message.id, { result: { sessions: state.chats.map((c) => ({ sessionId: c.id, title: c.title, cwd: c.cwd || "/home/sandbox", updatedAt: c.updatedAt })) } })
			}
			setTimeout(answer, state.chatsDelayMs)
		}
	})
	lines.on("close", () => done(0))
} else if (command.startsWith("rsync") && state.rsync) {
	// The local rsync serves the remote side; only the destination moves under the fake root.
	const args = command.split(" ").filter(Boolean)
	const dest = require("node:path").join(statePath + ".remote", args[args.length - 1])
	fs.mkdirSync(dest, { recursive: true })
	const child = require("node:child_process").spawn("rsync", [...args.slice(1, -1), dest], { stdio: "inherit" })
	child.on("exit", (code) => done(code ?? 1))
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
	setTimeout(() => {
		if (!state.tmux) done(0, "tmux=none\n")
		const now = Math.floor(Date.now() / 1000)
		const rows = state.sessions.map((s) => [s.name, now - 120, now - 60, s.attached ? 1 : 0, s.cwd].join("\t"))
		const links = state.sessions.filter((s) => s.chatId).map((s) => "chat=" + s.name + "\t" + s.chatId.slice(-6))
		done(0, ["tmux=" + state.tmux, ...rows, ...links, ""].join("\n"))
	}, state.listDelayMs || 0)
} else if (command.includes(" new-session ")) {
	const name = nameOf(/new-session -d -s '([a-z0-9-]+)'/)
	const cwd = nameOf(/ -c '([^']*)'/) || "/home/sandbox"
	const chatId = nameOf(/_([0-9a-f-]{36})\.jsonl/)
	state.sessions.push({ name, cwd, attached: false, chatId })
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
	const logPath = `${statePath}.log`
	writeFileSync(logPath, "")
	const state: Omit<FakeSshFileState, "log"> = {
		tmux: initial.tmux,
		kimchi: initial.kimchi ?? true,
		sessions: (initial.sessions ?? []).map((s) => ({
			name: s.name,
			cwd: s.cwd ?? "/home/sandbox",
			attached: s.attached ?? false,
			chatId: s.chatId,
		})),
		chats: initial.chats ?? [],
		chatsFail: initial.chatsFail ?? false,
		chatsDelayMs: initial.chatsDelayMs ?? 0,
		chatsHeld: initial.chatsHeld ?? false,
		listDelayMs: initial.listDelayMs ?? 0,
		rsync: initial.rsync ?? false,
	}
	writeFileSync(statePath, JSON.stringify(state, null, 2))
	const readState = () => JSON.parse(readFileSync(statePath, "utf-8")) as Omit<FakeSshFileState, "log">

	return {
		env: { PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`, KIMCHI_FAKE_SSH_STATE: statePath },
		remoteRoot: `${statePath}.remote`,
		update: (change) => {
			const next = readState()
			change(next)
			// The script reads this file at any time, so it must never see half of it.
			const tmp = `${statePath}.test`
			writeFileSync(tmp, JSON.stringify(next, null, 2))
			renameSync(tmp, statePath)
		},
		read: () => ({
			...readState(),
			log: readFileSync(logPath, "utf-8")
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line) as string),
		}),
	}
}
