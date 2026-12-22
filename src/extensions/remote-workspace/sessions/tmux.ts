/**
 * Pure tmux helpers for remote workspace sessions: the command strings the
 * remote login shell runs, version gating, list parsing and the config text.
 * The strings are part of the remote contract other clients follow, so keep
 * them stable.
 */

import { START_MODEL_ENV_KEY } from "../../auto-model/constants.js"
import { PERMISSIONS_ENV_KEY } from "../../permissions/constants.js"
import type { PermissionMode } from "../../permissions/types.js"
import { shellQuote } from "../../teleport/provisioning/sandbox-ssh.js"

export const TMUX_SOCKET = "kimchi"
/** Used inside double quotes so `$HOME` expands on the remote side. */
export const TMUX_CONFIG_PATH = "$HOME/.config/kimchi/tmux.conf"
export const MIN_TMUX = { major: 3, minor: 2 }
export const DETACH_HINT = "Ctrl+\\ leaves · kimchi keeps running"

export interface TmuxVersion {
	major: number
	minor: number
}

export interface ClientFeatures {
	rgb: boolean
	extkeys: boolean
	clipboard: boolean
}

export interface RunningSession {
	name: string
	cwd: string
	lastActivityAt: Date
	attachedClients: number
	/** `chatRefOf` the chat kimchi has open there. Unknown while it starts, or with kimchi before 1.43. */
	chatRef?: string
}

export interface StartSpec {
	name: string
	cwd: string
	resume: boolean
	/** The file of a saved chat to open. */
	chatPath?: string
	workspaceName: string
	/** Mode the remote kimchi starts in. Without it, the remote kimchi decides. */
	permissionMode?: PermissionMode
	/** `<provider>/<id>` the remote kimchi starts on, if it can. Without it, the remote kimchi decides. */
	model?: string
}

const CHAT_REF_RE = /^[0-9a-f]{6}$/
const SESSION_NAME_RE = /^[a-z0-9-]{1,64}$/

// Real tab characters: tmux prints a backslash-t in a -F format literally.
const LIST_FORMAT =
	"#{session_name}\t#{session_created}\t#{session_activity}\t#{session_attached}\t#{pane_current_path}"

export function tmuxPrefix(): string {
	return `tmux -u -L ${TMUX_SOCKET} -f "${TMUX_CONFIG_PATH}"`
}

export function isValidSessionName(name: string): boolean {
	return SESSION_NAME_RE.test(name)
}

function assertSessionName(name: string): void {
	if (!isValidSessionName(name)) throw new Error(`Invalid session name: ${JSON.stringify(name)}`)
}

export function parseTmuxVersion(text: string): TmuxVersion | undefined {
	const match = /(\d+)\.(\d+)/.exec(text)
	if (!match) return undefined
	return { major: Number(match[1]), minor: Number(match[2]) }
}

export function isUsableTmux(version: TmuxVersion | undefined): boolean {
	if (!version) return false
	if (version.major !== MIN_TMUX.major) return version.major > MIN_TMUX.major
	return version.minor >= MIN_TMUX.minor
}

/**
 * Shown while kimchi loads, which takes seconds. No newline: `\r` leaves the
 * cursor at the line start, so kimchi's first frame draws over the text. It
 * sits inside the single-quoted `bash -lc` script, so it must hold no `'`,
 * and no `%` or `\` because printf reads it as the format.
 */
const STARTING_LINE = 'printf "Starting kimchi…\\r"'

function kimchiLaunch({ resume, chatPath }: StartSpec, quote: (value: string) => string): string {
	// The path is an argument of its own, so it is quoted only once.
	if (chatPath !== undefined) return `bash -lc '${STARTING_LINE}; exec kimchi --session "$1"' kimchi ${quote(chatPath)}`
	return `bash -lc '${STARTING_LINE}; exec kimchi${resume ? " --resume" : ""}'`
}

/** tmux reads a `;` at the end of an argument as the end of the command, so that one is escaped. */
function tmuxArg(value: string): string {
	return shellQuote(value.replace(/;$/, "\\;"))
}

function exactTarget(name: string): string {
	return shellQuote(`=${name}`)
}

/** The name of the socket kimchi opens for a chat, see session-messages. */
export function chatRefOf(chatId: string): string {
	return chatId.slice(-6)
}

/**
 * Prints `chat=<session>\t<ref>` for each session. kimchi does not tell tmux
 * which chat it has open, but the pane's process holds a socket named after it.
 */
function chatLinksScript(): string {
	return [
		`${tmuxPrefix()} list-panes -a -F '#{session_name}\t#{pane_pid}' 2>/dev/null | while IFS='\t' read -r s p; do`,
		`for f in /proc/$p/fd/*; do l=$(readlink "$f" 2>/dev/null);`,
		// biome-ignore lint/suspicious/noTemplateCurlyInString: shell expansion
		'case "$l" in socket:*) i=${l#socket:?}; i=${i%?};',
		`awk -v i="$i" -v s="$s" '$7==i && $8 ~ /\\/live-sessions\\/[0-9a-f]+\\.sock$/ {n=split($8,a,"/"); r=a[n]; sub(/\\.sock$/,"",r); print "chat=" s "\t" r}' /proc/net/unix 2>/dev/null;;`,
		"esac; done; done; true",
	].join(" ")
}

export function listCommand(): string {
	return `command -v tmux >/dev/null 2>&1 || { echo "tmux=none"; exit 0; }; echo "tmux=$(tmux -V)"; ${tmuxPrefix()} list-sessions -F '${LIST_FORMAT}' 2>/dev/null || true; ${chatLinksScript()}`
}

export function createCommand(spec: StartSpec): string {
	assertSessionName(spec.name)
	// tmux expands `#` codes in the start folder, so a literal one is doubled.
	const cwd = spec.cwd.replaceAll("#", "##")
	const modeFlag = spec.permissionMode ? ` -e ${tmuxArg(`${PERMISSIONS_ENV_KEY}=${spec.permissionMode}`)}` : ""
	const modelFlag = spec.model ? ` -e ${tmuxArg(`${START_MODEL_ENV_KEY}=${spec.model}`)}` : ""
	// The separator stays outside quotes so the remote shell hands tmux a bare `;`.
	// set-option takes a pane target: `=name` alone is read as a window and fails,
	// so the trailing colon is needed to mean "session name".
	return [
		`${tmuxPrefix()} new-session -d -s ${shellQuote(spec.name)} -c ${tmuxArg(cwd)} -x 200 -y 50`,
		`-e ${tmuxArg(`KIMCHI_WORKSPACE_NAME=${spec.workspaceName}`)}${modeFlag}${modelFlag} -- ${kimchiLaunch(spec, tmuxArg)}`,
		`\\; set-option -t ${shellQuote(`=${spec.name}:`)} @kimchi_workspace ${tmuxArg(spec.workspaceName)}`,
	].join(" ")
}

export function featuresFlag(features: ClientFeatures): string | undefined {
	const names: string[] = []
	if (features.rgb) names.push("RGB")
	if (features.extkeys) names.push("extkeys")
	if (features.clipboard) names.push("clipboard")
	return names.length > 0 ? names.join(",") : undefined
}

/** How long a notice stays after attach, unless a key hides it. tmux freezes the screen meanwhile, so keep it short. */
export const NOTICE_DISPLAY_MS = 4000

/** One line: tmux shows a message on a single status line. */
function oneLine(text: string): string {
	return text.replace(/\s*\n\s*/g, " ").trim()
}

/**
 * `notice` is something the user must see inside the session (the local TUI
 * is hidden while attached). tmux cuts it at the terminal width, so it must be short.
 */
export function attachCommand(spec: StartSpec, features: ClientFeatures, notice?: string): string {
	assertSessionName(spec.name)
	const flag = featuresFlag(features)
	const featuresPart = flag === undefined ? "" : ` -T ${shellQuote(flag)}`
	const attach = `exec ${tmuxPrefix()}${featuresPart} attach-session -t ${exactTarget(spec.name)}`
	const text = notice === undefined ? "" : oneLine(notice)
	if (!text) return attach
	// tmux expands `#` formats and `%` time codes in a message, so literal ones are doubled.
	const message = text.replace(/[#%]/g, "$&$&")
	return `${attach} \\; display-message -d ${NOTICE_DISPLAY_MS} ${shellQuote(message)}`
}

export function existsCommand(name: string): string {
	assertSessionName(name)
	return `${tmuxPrefix()} has-session -t ${exactTarget(name)}`
}

export function stopCommand(name: string): string {
	assertSessionName(name)
	return `${tmuxPrefix()} kill-session -t ${exactTarget(name)}`
}

/** Without tmux there is no message line, so the notice is printed before kimchi starts. */
export function plainAttachCommand(spec: StartSpec, notice?: string): string {
	assertSessionName(spec.name)
	const exportMode = spec.permissionMode ? `export ${PERMISSIONS_ENV_KEY}=${shellQuote(spec.permissionMode)} && ` : ""
	const exportModel = spec.model ? `export ${START_MODEL_ENV_KEY}=${shellQuote(spec.model)} && ` : ""
	const launch = `cd ${shellQuote(spec.cwd)} && ${exportMode}${exportModel}exec ${kimchiLaunch(spec, shellQuote)}`
	const text = notice === undefined ? "" : oneLine(notice)
	return text ? `printf '%s\\n\\n' ${shellQuote(text)}; ${launch}` : launch
}

const DIGITS_RE = /^\d+$/

function parseSessionRow(line: string): RunningSession | undefined {
	const parts = line.split("\t")
	if (parts.length < 5) return undefined
	const [name, created, activity, attached] = parts
	if (!isValidSessionName(name)) return undefined
	if (!DIGITS_RE.test(created) || !DIGITS_RE.test(activity) || !DIGITS_RE.test(attached)) return undefined
	return {
		name,
		// The path is the last field and may itself contain tabs.
		cwd: parts.slice(4).join("\t"),
		lastActivityAt: new Date(Number(activity) * 1000),
		attachedClients: Number(attached),
	}
}

export function parseListOutput(stdout: string): { tmux?: TmuxVersion; sessions: RunningSession[] } {
	let tmux: TmuxVersion | undefined
	let sawVersion = false
	const sessions: RunningSession[] = []
	const refs = new Map<string, Set<string>>()
	for (const rawLine of stdout.split("\n")) {
		const line = rawLine.replace(/\r$/, "")
		if (line.startsWith("tmux=")) {
			if (!sawVersion) {
				sawVersion = true
				const value = line.slice("tmux=".length)
				tmux = value === "none" ? undefined : parseTmuxVersion(value)
			}
			continue
		}
		if (line.startsWith("chat=")) {
			const [name = "", ...rest] = line.slice("chat=".length).split("\t")
			const ref = rest.join("\t")
			if (CHAT_REF_RE.test(ref)) refs.set(name, (refs.get(name) ?? new Set()).add(ref))
			continue
		}
		const session = parseSessionRow(line)
		if (session) sessions.push(session)
	}
	for (const session of sessions) {
		const found = refs.get(session.name)
		if (found?.size === 1) session.chatRef = [...found][0]
	}
	return tmux ? { tmux, sessions } : { sessions }
}

/** Config lines that need a newer tmux than MIN_TMUX. The prepare script gates them. */
export const PASSTHROUGH_CONFIG_LINE = "set -g allow-passthrough on"
export const CSI_U_CONFIG_LINE = "set -s extended-keys-format csi-u"

/** The config lines every supported tmux accepts. */
export function tmuxConfigText(): string {
	return [
		'set -s default-terminal "tmux-256color"',
		"set -s escape-time 10",
		"set -s set-clipboard on",
		"set -s focus-events on",
		"set -s extended-keys on",
		"set -g status on",
		"set -g status-position bottom",
		"set -g status-style 'bg=colour236,fg=colour252'",
		"set -g status-left-length 60",
		"set -g status-right-length 80",
		// On the left: tmux cuts the right part first. The name hides when both do not fit.
		`set -g status-left '${DETACH_HINT}  '`,
		"set -g status-right '#{?#{e|<:#{client_width},80},,REMOTE WORKSPACE · #{@kimchi_workspace}}'",
		"set -g window-status-format ''",
		"set -g window-status-current-format ''",
		// tmux's own right-click menus on the bar can open and kill windows.
		"unbind -n MouseDown3Status",
		"unbind -n MouseDown3StatusLeft",
		"unbind -n M-MouseDown3Status",
		"unbind -n M-MouseDown3StatusLeft",
		"set -g mouse on",
		"set -g history-limit 50000",
		"set -g prefix None",
		"set -g prefix2 None",
		"set -g window-size latest",
		"set -g set-titles on",
		'set -g set-titles-string "#{session_name} · #{@kimchi_workspace} (remote)"',
		"set-environment -g COLORTERM truecolor",
		"set-environment -g KIMCHI_TMUX 1",
		String.raw`bind -n 'C-\' detach-client`,
		"",
	].join("\n")
}
