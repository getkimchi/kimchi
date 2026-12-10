/**
 * One ssh call that gets a workspace ready for a session: write kimchi's
 * tmux config, find tmux and kimchi, and clone the repo. The script goes on
 * stdin so nothing long or secret sits on the command line.
 */

import { shellQuote } from "../../teleport/provisioning/sandbox-ssh.js"
import type { RemoteSsh, RemoteTarget } from "./remote-ssh.js"
import {
	CSI_U_CONFIG_LINE,
	PASSTHROUGH_CONFIG_LINE,
	parseTmuxVersion,
	type TmuxVersion,
	tmuxConfigText,
} from "./tmux.js"

/** `dir` is the repo basename; the clone goes to `$HOME/<dir>`. */
export interface ClonePlanInput {
	httpsUrl: string
	branch?: string
	dir: string
}

export interface PrepareResult {
	tmux?: TmuxVersion
	kimchiPath?: string
	cwd: string
	clone: "cloned" | "existing" | "failed" | "none"
	cloneError?: string
}

const PREPARE_TIMEOUT_MS = 120_000
const MAX_CLONE_ERROR_LINES = 20
const SAFE_DIR_RE = /^[A-Za-z0-9._-]+$/

export function isSafeCloneDir(dir: string): boolean {
	return SAFE_DIR_RE.test(dir) && dir !== "." && dir !== ".."
}

const CONFIG_FILE = '"$HOME/.config/kimchi/tmux.conf"'

// Every child reads /dev/null: bash -s reads this script from stdin, and a
// child that reads stdin would swallow the rest of it.
function tmuxSection(): string {
	return [
		"ver=$(tmux -V 2>/dev/null </dev/null || true)",
		'[ -n "$ver" ] || ver=none',
		"printf 'tmux=%s\\n' \"$ver\"",
		'if [ "$ver" != none ]; then',
		'  mkdir -p "$HOME/.config/kimchi"',
		`  cat > ${CONFIG_FILE} <<'KIMCHI_TMUX_CONF'`,
		`${tmuxConfigText()}KIMCHI_TMUX_CONF`,
		"  num=$(printf '%s\\n' \"$ver\" | awk '{ if (match($0, /[0-9]+\\.[0-9]+/)) { split(substr($0, RSTART, RLENGTH), p, \".\"); print p[1] * 1000 + p[2] } else print 0 }')",
		`  if [ "$num" -ge 3003 ]; then printf '%s\\n' ${shellQuote(PASSTHROUGH_CONFIG_LINE)} >> ${CONFIG_FILE}; fi`,
		`  if [ "$num" -ge 3005 ]; then printf '%s\\n' ${shellQuote(CSI_U_CONFIG_LINE)} >> ${CONFIG_FILE}; fi`,
		"fi",
	].join("\n")
}

function kimchiSection(): string {
	// A login shell finds kimchi where the session will start it. Profile
	// output can come first, so keep only the last line.
	return [
		"kpath=$(bash -lc 'command -v kimchi' 2>/dev/null </dev/null) && kpath=$(printf '%s\\n' \"$kpath\" | tail -n 1)",
		'[ -n "$kpath" ] || kpath=none',
		"printf 'kimchi=%s\\n' \"$kpath\"",
	].join("\n")
}

function cloneSection(clone: ClonePlanInput | undefined): string {
	if (!clone) return ["echo clone=none", 'cwd="$HOME"'].join("\n")
	if (!isSafeCloneDir(clone.dir)) {
		return ["echo clone=failed", "echo 'clone_error=Unsafe folder name'", 'cwd="$HOME"'].join("\n")
	}
	const branch = clone.branch === undefined ? "" : ` --branch ${shellQuote(clone.branch)}`
	return [
		`dir="$HOME"/${shellQuote(clone.dir)}`,
		'cwd="$HOME"',
		'if [ -d "$dir/.git" ]; then',
		"  echo clone=existing",
		'  cwd="$dir"',
		// GIT_TERMINAL_PROMPT=0: fail instead of waiting for a password nobody can type.
		`elif err=$(GIT_TERMINAL_PROMPT=0 git clone --depth 1${branch} -- ${shellQuote(clone.httpsUrl)} "$dir" 2>&1 >/dev/null </dev/null); then`,
		"  echo clone=cloned",
		'  cwd="$dir"',
		"else",
		"  echo clone=failed",
		`  printf '%s\\n' "$err" | tail -n ${MAX_CLONE_ERROR_LINES} | sed 's/^/clone_error=/'`,
		"fi",
	].join("\n")
}

export function buildPrepareScript(clone?: ClonePlanInput): string {
	return [tmuxSection(), kimchiSection(), cloneSection(clone), "printf 'cwd=%s\\n' \"$cwd\"", ""].join("\n")
}

const CLONE_STATES = new Set<PrepareResult["clone"]>(["cloned", "existing", "failed", "none"])

function isCloneState(value: string): value is PrepareResult["clone"] {
	return CLONE_STATES.has(value as PrepareResult["clone"])
}

export function parsePrepareOutput(stdout: string): PrepareResult {
	let tmux: TmuxVersion | undefined
	let kimchiPath: string | undefined
	let cwd: string | undefined
	let clone: PrepareResult["clone"] = "none"
	const seen = new Set<string>()
	const cloneErrors: string[] = []

	for (const rawLine of stdout.split("\n")) {
		const line = rawLine.replace(/\r$/, "")
		const eq = line.indexOf("=")
		if (eq <= 0) continue
		const key = line.slice(0, eq)
		const value = line.slice(eq + 1)
		if (key === "clone_error") {
			if (cloneErrors.length < MAX_CLONE_ERROR_LINES) cloneErrors.push(value)
			continue
		}
		// First value wins, so stray output later in the stream cannot override it.
		if (seen.has(key)) continue
		if (key === "tmux") tmux = value === "none" ? undefined : parseTmuxVersion(value)
		else if (key === "kimchi") kimchiPath = value === "none" || value === "" ? undefined : value
		else if (key === "clone" && isCloneState(value)) clone = value
		else if (key === "cwd" && value !== "") cwd = value
		else continue
		seen.add(key)
	}

	if (cwd === undefined) throw new Error("The prepare output has no cwd line")
	const result: PrepareResult = { cwd, clone }
	if (tmux) result.tmux = tmux
	if (kimchiPath) result.kimchiPath = kimchiPath
	if (cloneErrors.length > 0) result.cloneError = cloneErrors.join("\n")
	return result
}

function firstLine(text: string): string {
	return (
		text
			.split("\n")
			.map((line) => line.trim())
			.find((line) => line.length > 0) ?? ""
	)
}

export async function runPrepare(
	ssh: RemoteSsh,
	target: RemoteTarget,
	clone?: ClonePlanInput,
	signal?: AbortSignal,
): Promise<PrepareResult> {
	const result = await ssh.exec(target, "bash -s", {
		stdin: buildPrepareScript(clone),
		timeoutMs: PREPARE_TIMEOUT_MS,
		signal,
	})
	const fail = () => {
		const detail = firstLine(result.stderr) || `ssh exited with code ${result.code}`
		return new Error(`Could not prepare ${target.workspaceName}: ${detail}`)
	}
	// 255 is ssh's own failure code: the script never ran, or ran only in part.
	if (result.code === 255) throw fail()
	try {
		return parsePrepareOutput(result.stdout)
	} catch {
		throw fail()
	}
}
