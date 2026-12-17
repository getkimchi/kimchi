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

/** Start in `$HOME/<existingDir>` when that clone exists, else in home. Never clones. */
export interface ReusePlan {
	existingDir: string
}

export interface PrepareResult {
	tmux?: TmuxVersion
	kimchiPath?: string
	cwd: string
	clone: "cloned" | "existing" | "failed" | "none"
	cloneError?: string
}

const PREPARE_TIMEOUT_MS = 120_000
/** Below the ssh timeout, so a slow clone still opens a session, in the home folder. */
const CLONE_TIMEOUT_SECONDS = 100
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
		`  cat > ${CONFIG_FILE} <<'TMUX_CONF_EOF'`,
		`${tmuxConfigText()}TMUX_CONF_EOF`,
		"  num=$(printf '%s\\n' \"$ver\" | awk '{ if (match($0, /[0-9]+\\.[0-9]+/)) { split(substr($0, RSTART, RLENGTH), p, \".\"); print p[1] * 1000 + p[2] } else print 0 }')",
		`  if [ "$num" -ge 3003 ]; then printf '%s\\n' ${shellQuote(PASSTHROUGH_CONFIG_LINE)} >> ${CONFIG_FILE}; fi`,
		`  if [ "$num" -ge 3005 ]; then printf '%s\\n' ${shellQuote(CSI_U_CONFIG_LINE)} >> ${CONFIG_FILE}; fi`,
		"fi",
	].join("\n")
}

function kimchiSection(): string {
	// A login shell finds kimchi where the session will start it. Profile
	// output can come first, so keep only the last line. On failure that output
	// is still captured, so drop it.
	return [
		"if kpath=$(bash -lc 'command -v kimchi' 2>/dev/null </dev/null); then kpath=$(printf '%s\\n' \"$kpath\" | tail -n 1); else kpath=; fi",
		'[ -n "$kpath" ] || kpath=none',
		"printf 'kimchi=%s\\n' \"$kpath\"",
	].join("\n")
}

function reuseSection(dir: string): string {
	return [
		`dir="$HOME"/${shellQuote(dir)}`,
		'if [ -d "$dir/.git" ]; then',
		"  echo clone=existing",
		'  cwd="$dir"',
		"else",
		"  echo clone=none",
		'  cwd="$HOME"',
		"fi",
	].join("\n")
}

function cloneSection(plan: ClonePlanInput | ReusePlan | undefined): string {
	const home = ["echo clone=none", 'cwd="$HOME"'].join("\n")
	if (!plan) return home
	if ("existingDir" in plan) return isSafeCloneDir(plan.existingDir) ? reuseSection(plan.existingDir) : home
	const clone = plan
	if (!isSafeCloneDir(clone.dir)) {
		return ["echo clone=failed", "echo 'clone_error=Unsafe folder name'", 'cwd="$HOME"'].join("\n")
	}
	const dir = shellQuote(clone.dir)
	const branch = clone.branch === undefined ? "" : ` --branch ${shellQuote(clone.branch)}`
	// Clone next to the target and rename at the end: a lost connection or a timeout
	// must not leave a half clone that the next session would open as ready.
	return [
		`dir="$HOME"/${dir}`,
		'cwd="$HOME"',
		'if [ -d "$dir/.git" ]; then',
		"  echo clone=existing",
		'  cwd="$dir"',
		// rmdir removes only an empty folder, which git would also clone into.
		'elif [ -e "$dir" ] && ! rmdir "$dir" 2>/dev/null; then',
		"  echo clone=failed",
		`  echo 'clone_error=~/${clone.dir} already exists and is not a git clone'`,
		'elif ! tmp=$(mktemp -d "$HOME/.kimchi-clone.XXXXXX" 2>&1 </dev/null); then',
		"  echo clone=failed",
		"  printf 'clone_error=%s\\n' \"$tmp\"",
		"else",
		"  limit=",
		`  if command -v timeout >/dev/null 2>&1; then limit='timeout -k 5 ${CLONE_TIMEOUT_SECONDS}'; fi`,
		// GIT_TERMINAL_PROMPT=0: fail instead of waiting for a password nobody can type.
		`  err=$(GIT_TERMINAL_PROMPT=0 $limit git clone --depth 1${branch} -- ${shellQuote(clone.httpsUrl)} "$tmp"/${dir} 2>&1 >/dev/null </dev/null)`,
		"  rc=$?",
		// GNU timeout exits 124, or 137 after SIGKILL. busybox exits 143.
		`  case "$limit:$rc" in ?*:124|?*:137|?*:143) err='The clone took longer than ${CLONE_TIMEOUT_SECONDS} seconds';; esac`,
		"  state=failed",
		'  if [ "$rc" -eq 0 ]; then',
		`    if [ ! -e "$dir" ] && mv "$tmp"/${dir} "$dir"; then state=cloned`,
		'    elif [ -d "$dir/.git" ]; then state=existing',
		`    else err='~/${clone.dir} could not be created'; fi`,
		"  fi",
		// Before any output: a lost connection ends the script at its next write.
		'  rm -rf "$tmp"',
		"  echo clone=$state",
		'  if [ "$state" = failed ]; then',
		`    printf '%s\\n' "$err" | tail -n ${MAX_CLONE_ERROR_LINES} | sed 's/^/clone_error=/'`,
		"  else",
		'    cwd="$dir"',
		"  fi",
		"fi",
	].join("\n")
}

export function buildPrepareScript(plan?: ClonePlanInput | ReusePlan): string {
	return [tmuxSection(), kimchiSection(), cloneSection(plan), "printf 'cwd=%s\\n' \"$cwd\"", ""].join("\n")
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
	plan?: ClonePlanInput | ReusePlan,
	signal?: AbortSignal,
): Promise<PrepareResult> {
	const result = await ssh.exec(target, "bash -s", {
		stdin: buildPrepareScript(plan),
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
