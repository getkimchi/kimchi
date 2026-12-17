/**
 * TUI adapter for remote sessions: kimchi runs in a tmux session in the
 * workspace (plain ssh without tmux), and the local terminal is handed to it
 * over ssh. The surface-free steps live in `./sessions/`.
 */

import { randomInt } from "node:crypto"
import { basename } from "node:path"
import type { WorkspaceCredentials, WorkspaceStatus } from "../../sandbox/cloud/types.js"
import { detectColorMode } from "../../terminal-bg-probe.js"
import { claimRawInputCapture } from "../shared-input.js"
import { getSideChatHost, missingHarnessMembers } from "../side-chat/harness.js"
import { info, refuse, warn } from "../teleport/commands/errors.js"
import { formatLocalPackagesShortNotice, formatLocalPackagesWarning } from "../teleport/provisioning/local-packages.js"
import type { TeleportContext } from "../teleport/types.js"
import { createTeleportProgress, type TeleportProgress } from "../teleport/ui/progress.js"
import { type HandoffTui, runChildWithTTYHandoff } from "../teleport/ui/tty-handoff.js"
import { getKittyKeyboardSupport } from "../terminal-compat/keyboard-capability.js"
import { type SavedChatNode, serverName, type WorkspaceTarget } from "./service.js"
import { locateChat } from "./sessions/chats.js"
import {
	type ClonePlanResult,
	type ConnectCallbacks,
	ConnectError,
	type ConnectInput,
	connectWorkspace,
	planClone,
	planResumeDir,
	provisionWorkspace,
} from "./sessions/connect.js"
import { type SessionKeeper, selectKeeper, TmuxKeeper } from "./sessions/keeper.js"
import { type PrepareResult, runPrepare } from "./sessions/prepare.js"
import { createRemoteSsh, type RemoteSsh, RemoteSshError, type RemoteTarget } from "./sessions/remote-ssh.js"
import { type ClientFeatures, chatRefOf, type StartSpec } from "./sessions/tmux.js"

const SESSION_NAME_MAX = 40
const SUFFIX_LENGTH = 6
const SUFFIX_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789"

export const PROGRESS_TITLE = "Remote workspace"
export const PREPARE_STEP = "Preparing the workspace"
export const NO_TMUX_NOTICE =
	"This workspace has no tmux 3.2+, so the session stops when you disconnect. Saved chats stay in the workspace."

const INTERACTIVE_ONLY = "/remote-workspaces needs the interactive terminal."
const NO_CREDENTIALS = "No credentials configured. Run `kimchi` and sign in (API key or SSO)."

export type SessionAction = "start" | "open" | "connect"

/** These flows have no cancel, so the hint must not offer Esc. */
export const SESSION_PROGRESS_HINT = "Keys are paused until this finishes."

/**
 * Header of the progress overlay. Only a hibernated workspace is resumed. A
 * starting workspace is not resumed, so the header says that kimchi waits.
 */
export function sessionProgressHeader(action: SessionAction, name: string, status: WorkspaceStatus): string {
	if (status === "starting") return `Waiting for ${name} to start`
	if (status === "hibernated") {
		if (action === "start") return `Resuming ${name} to start a session`
		if (action === "open") return `Resuming ${name} to open the chat`
		return `Resuming ${name} to connect`
	}
	if (action === "start") return `Starting a session in ${name}`
	if (action === "open") return `Opening a chat in ${name}`
	return `Connecting to ${name}`
}

/** Shown on the empty ssh screen until the remote side draws. */
export function connectingBanner(name: string): string {
	return `Connecting to ${name}…`
}

/**
 * Holds the raw input capture until `stop()`: without it, the global Ctrl+C
 * listener sees the key first, and a second press quits kimchi. Every caller
 * stops the progress before ssh takes the terminal.
 */
function sessionProgress(ctx: TeleportContext, action: SessionAction, target: WorkspaceTarget): TeleportProgress {
	const release = claimRawInputCapture()
	const progress = createTeleportProgress(ctx.ui, {
		title: PROGRESS_TITLE,
		header: sessionProgressHeader(action, target.name, target.status),
		hint: SESSION_PROGRESS_HINT,
	})
	return {
		...progress,
		stop() {
			progress.stop()
			release()
		},
	}
}

function randomSuffix(): string {
	let out = ""
	for (let i = 0; i < SUFFIX_LENGTH; i++) out += SUFFIX_ALPHABET[randomInt(SUFFIX_ALPHABET.length)]
	return out
}

/** `<folder>-<6 random [a-z0-9]>`, at most 40 characters, a valid tmux session name. */
export function newSessionName(cwd: string, suffix: string = randomSuffix()): string {
	const slug = basename(cwd)
		.toLowerCase()
		.replace(/[^a-z0-9-]+/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-|-$/g, "")
	const prefix = slug.slice(0, SESSION_NAME_MAX - suffix.length - 1).replace(/-+$/, "") || "kimchi"
	return `${prefix}-${suffix}`
}

export function leftRunningNotice(session: string, workspace: string): string {
	return `Left ${session} in ${workspace}. It keeps running. Open /remote-workspaces to return.`
}

export function endedNotice(session: string, workspace: string): string {
	// A session may end before any chat was made, so the text does not claim one exists.
	return `Session ${session} in ${workspace} ended. To continue a saved chat, open /remote-workspaces.`
}

export function goneNotice(session: string): string {
	return `Session ${session} is no longer running.`
}

export function chatGoneNotice(workspace: string): string {
	return `This chat no longer exists in ${workspace}.`
}

export function leftNotice(session: string, workspace: string): string {
	return `Left ${session} in ${workspace}.`
}

function errorText(err: unknown): string {
	return err instanceof Error ? err.message : String(err)
}

/** git prints progress first; its last line holds the reason. */
function lastLine(text: string): string {
	const lines = text
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line.length > 0)
	return lines[lines.length - 1] ?? ""
}

/** Short: tmux shows one line. The full reason shows after leaving. */
export function cloneFailedInSession(repo: string): string {
	return `Could not clone ${repo}. Started in home. Leave to see why.`
}

/**
 * The remote screen's copy of the local package warning, which the handover
 * hides. tmux shows one short line; plain ssh prints the full text.
 */
function localPackagesInSession(keeper: SessionKeeper, sources: readonly string[]): string[] {
	if (sources.length === 0) return []
	return [keeper.kind === "plain" ? formatLocalPackagesWarning(sources) : formatLocalPackagesShortNotice(sources)]
}

/** What the local terminal can do, so remote tmux passes it through. */
export function localClientFeatures(): ClientFeatures {
	return {
		rgb: detectColorMode() === "truecolor",
		extkeys: getKittyKeyboardSupport() === true,
		// Terminal.app ignores OSC 52 clipboard writes.
		clipboard: process.env.TERM_PROGRAM !== "Apple_Terminal",
	}
}

/** ssh needs the real TTY, which only the interactive TUI can hand over. */
function requireHandoffTui(ctx: TeleportContext): HandoffTui {
	if (ctx.mode !== "tui") refuse(ctx, INTERACTIVE_ONLY)
	const tui = getSideChatHost()?.ui
	if (!tui) {
		// The TUI comes from the side-chat harness, so an incompatible pi hides a live TUI.
		const missing = missingHarnessMembers()
		if (missing.length > 0) {
			refuse(
				ctx,
				`/remote-workspaces cannot reach the Kimchi screen in this build (missing ${missing.join(", ")}). Update kimchi.`,
			)
		}
		refuse(ctx, INTERACTIVE_ONLY)
	}
	if (!ctx.credentials.token) refuse(ctx, NO_CREDENTIALS)
	return tui
}

function progressCallbacks(ctx: TeleportContext, progress: TeleportProgress): ConnectCallbacks {
	return {
		onStep: (label) => progress.step(label),
		onStepDone: (label) => progress.complete(label),
		onNotice: (severity, message) => (severity === "warning" ? warn(ctx, message) : info(ctx, message)),
	}
}

function connectInput(ctx: TeleportContext, target: WorkspaceTarget): ConnectInput {
	return {
		workspaceId: target.id,
		workspaceName: serverName(target),
		cwd: ctx.cwd,
		credentials: ctx.credentials,
		endpoint: ctx.endpoint,
		configPath: ctx.configPath,
		signal: ctx.signal,
	}
}

/** Wake and wait; a connect failure becomes the user's error notice. */
async function connect(
	ctx: TeleportContext,
	target: WorkspaceTarget,
	input: ConnectInput,
	cb: ConnectCallbacks,
): Promise<{ creds: WorkspaceCredentials; remote: RemoteTarget }> {
	let creds: WorkspaceCredentials
	try {
		creds = await connectWorkspace(input, cb)
	} catch (err) {
		if (err instanceof ConnectError) refuse(ctx, err.message, err)
		throw err
	}
	const remote: RemoteTarget = {
		workspaceName: target.name,
		host: creds.host,
		credentials: input.credentials,
	}
	return { creds, remote }
}

/** Runs one remote step and refuses on failure. ssh's own errors get `prefix` to say which step failed. */
async function remoteStep<T>(ctx: TeleportContext, prefix: string, run: () => Promise<T>): Promise<T> {
	try {
		return await run()
	} catch (err) {
		if (ctx.signal?.aborted) throw err
		refuse(ctx, err instanceof RemoteSshError ? `${prefix}: ${err.message}` : errorText(err), err)
	}
}

async function handOver(
	ctx: TeleportContext,
	tui: HandoffTui,
	ssh: RemoteSsh,
	target: RemoteTarget,
	remoteCommand: string,
): Promise<void> {
	const argv = ssh.interactiveArgv(target, remoteCommand)
	let code: number
	try {
		code = await runChildWithTTYHandoff({
			cmd: argv.cmd,
			args: argv.args,
			env: argv.env,
			signal: ctx.signal,
			tui,
			banner: connectingBanner(target.workspaceName),
		})
	} catch (err) {
		refuse(ctx, `Failed to launch ssh: ${errorText(err)}`)
	}
	// 130 (SIGINT) and 143 (SIGTERM) are normal ways to leave; only warn on real failures.
	if (code !== 0 && code !== 130 && code !== 143) warn(ctx, `ssh exited with code ${code}.`)
}

/**
 * tmux attach exits 0 on both detach and session end, so ask tmux. Notes from
 * before the handover join this notice: the TUI shows only the latest info
 * line, and the handover hid them.
 */
async function afterLeave(
	ctx: TeleportContext,
	keeper: SessionKeeper,
	target: RemoteTarget,
	session: string,
	notes: string[],
): Promise<void> {
	const workspace = target.workspaceName
	let text: string
	if (keeper.kind === "plain") {
		text = endedNotice(session, workspace)
	} else {
		let running: boolean | undefined
		try {
			running = await keeper.exists(target, session, ctx.signal)
		} catch {
			running = undefined
		}
		if (running === true) text = leftRunningNotice(session, workspace)
		else if (running === false) text = endedNotice(session, workspace)
		else text = leftNotice(session, workspace)
	}
	info(ctx, [text, ...notes].join("\n"))
}

/** Called just before ssh takes the terminal, which can then stay busy for hours. */
interface ConnectingOption {
	onConnecting?: () => void
}

export interface StartSessionOptions extends ConnectingOption {
	/** Start the remote kimchi's own /resume picker. It lists the chats of its folder, so use this repo's clone if there is one. */
	resume?: boolean
}

/** Start kimchi in the workspace and hand the terminal to it. */
export async function startNewSession(
	ctx: TeleportContext,
	target: WorkspaceTarget,
	opts: StartSessionOptions = {},
): Promise<void> {
	const tui = requireHandoffTui(ctx)
	const resume = opts.resume === true
	let plan: ClonePlanResult | undefined
	let resumeDir: string | undefined
	if (resume) {
		resumeDir = await planResumeDir({ cwd: ctx.cwd, signal: ctx.signal })
	} else {
		plan = await planClone({ cwd: ctx.cwd, workspaceName: target.name, signal: ctx.signal })
		// One notice: the TUI shows only the latest, so separate ones would hide each other.
		info(ctx, plan.notices.join("\n"))
	}

	const ssh = createRemoteSsh()
	const input = connectInput(ctx, target)
	const progress = sessionProgress(ctx, "start", target)
	const cb = progressCallbacks(ctx, progress)
	let remote: RemoteTarget
	let prepared: PrepareResult
	let keeper: SessionKeeper
	let spec: StartSpec
	let omittedPackages: string[]
	try {
		const connected = await connect(ctx, target, input, cb)
		remote = connected.remote
		omittedPackages = await provisionWorkspace(input, connected.creds, cb)
		progress.step(PREPARE_STEP)
		prepared = await remoteStep(ctx, `Could not prepare ${target.name}`, () =>
			runPrepare(ssh, remote, resumeDir ? { existingDir: resumeDir } : plan?.clone, ctx.signal),
		)
		progress.complete("Workspace ready")
		requireKimchi(ctx, prepared, target)

		keeper = selectKeeper(prepared.tmux, ssh)
		spec = {
			// The home folder name says nothing; a resumed chat gets a name that says what it is.
			name: newSessionName(resume ? "resume" : prepared.cwd),
			cwd: prepared.cwd,
			resume,
			workspaceName: target.name,
			// A resumed chat keeps the mode and model saved in it.
			permissionMode: resume ? undefined : ctx.getPermissionMode?.(),
			model: resume ? undefined : ctx.getModel?.(),
		}
		await createSession(ctx, progress, keeper, remote, spec)
	} finally {
		// Close the overlay before handing the terminal to ssh, and on every refusal.
		progress.stop()
	}

	// `notes` join the notice after leaving. `inSession` is shown on the remote
	// screen, because the local TUI is hidden while the user is attached.
	const notes: string[] = []
	const inSession: string[] = []
	if (plan?.clone && prepared.clone === "failed") {
		const reason = lastLine(prepared.cloneError ?? "") || "unknown error"
		const cloneFailed = `Could not clone ${plan.repo}: ${reason}. The session started in the workspace home.`
		warn(ctx, cloneFailed)
		inSession.push(keeper.kind === "plain" ? cloneFailed : cloneFailedInSession(plan.repo ?? plan.clone.dir))
	} else if (plan?.clone && prepared.clone === "existing") {
		notes.push(`Using the existing folder ~/${plan.clone.dir}.`)
	}
	inSession.push(...localPackagesInSession(keeper, omittedPackages))
	await enterSession(ctx, { tui, ssh, keeper, remote, spec, notes, inSession, onConnecting: opts.onConnecting })
}

export interface OpenChatOptions extends ConnectingOption {
	/** Open it even when a running session may have it open already. */
	allowUnknown?: boolean
}

/**
 * Open a saved chat. Two kimchis on one chat split it, so a chat that runs in
 * tmux is attached, and "unknown" means that a running session may have it.
 */
export async function openSavedChat(
	ctx: TeleportContext,
	target: WorkspaceTarget,
	chat: SavedChatNode,
	opts: OpenChatOptions = {},
): Promise<"opened" | "gone" | "unknown"> {
	const tui = requireHandoffTui(ctx)
	const ssh = createRemoteSsh()
	const input = connectInput(ctx, target)
	const progress = sessionProgress(ctx, "open", target)
	const cb = progressCallbacks(ctx, progress)
	const failed = `Could not open the chat in ${target.name}`
	let remote: RemoteTarget
	let keeper: SessionKeeper
	let spec: StartSpec
	let omittedPackages: string[]
	try {
		const connected = await connect(ctx, target, input, cb)
		remote = connected.remote
		omittedPackages = await provisionWorkspace(input, connected.creds, cb)
		progress.step(PREPARE_STEP)
		const prepared = await remoteStep(ctx, `Could not prepare ${target.name}`, () =>
			runPrepare(ssh, remote, undefined, ctx.signal),
		)
		requireKimchi(ctx, prepared, target)
		keeper = selectKeeper(prepared.tmux, ssh)
		// Read again: the panel's list may be old.
		const running = await remoteStep(ctx, failed, () => keeper.list(remote, ctx.signal))
		const open = running.find((session) => session.chatRef === chatRefOf(chat.chatId))
		if (!open && !opts.allowUnknown && running.some((session) => session.chatRef === undefined)) return "unknown"
		if (open) {
			spec = { name: open.name, cwd: open.cwd, resume: false, workspaceName: target.name }
			progress.complete("Workspace ready")
		} else {
			const found = await remoteStep(ctx, failed, () =>
				locateChat(ssh, remote, { id: chat.chatId, cwd: chat.cwd }, ctx.signal),
			)
			if (!found) {
				warn(ctx, chatGoneNotice(target.name))
				return "gone"
			}
			progress.complete("Workspace ready")
			spec = {
				name: newSessionName(found.cwd),
				cwd: found.cwd,
				resume: false,
				chatPath: found.path,
				workspaceName: target.name,
			}
			await createSession(ctx, progress, keeper, remote, spec)
		}
	} finally {
		progress.stop()
	}
	const inSession = localPackagesInSession(keeper, omittedPackages)
	await enterSession(ctx, { tui, ssh, keeper, remote, spec, notes: [], inSession, onConnecting: opts.onConnecting })
	return "opened"
}

function requireKimchi(ctx: TeleportContext, prepared: PrepareResult, target: WorkspaceTarget): void {
	if (!prepared.kimchiPath) refuse(ctx, `kimchi is not installed in ${target.name}. Open a shell (Enter) to check.`)
}

async function createSession(
	ctx: TeleportContext,
	progress: TeleportProgress,
	keeper: SessionKeeper,
	remote: RemoteTarget,
	spec: StartSpec,
): Promise<void> {
	if (keeper.kind !== "tmux") return
	progress.step("Starting session")
	await remoteStep(ctx, `Could not start session ${spec.name}`, () => keeper.create(remote, spec, ctx.signal))
	progress.complete("Session started")
}

interface EnterInput extends ConnectingOption {
	tui: HandoffTui
	ssh: RemoteSsh
	keeper: SessionKeeper
	remote: RemoteTarget
	spec: StartSpec
	/** Added to the notice after leaving. */
	notes: string[]
	/** Shown on the remote screen. */
	inSession: string[]
}

async function enterSession(ctx: TeleportContext, input: EnterInput): Promise<void> {
	const { tui, ssh, keeper, remote, spec, notes } = input
	const inSession = [...input.inSession]
	// A warning, not info: it stays visible after the session ends and explains why it ended.
	if (keeper.kind === "plain") {
		warn(ctx, NO_TMUX_NOTICE)
		inSession.push(NO_TMUX_NOTICE)
	}
	const attach = keeper.attachCommand(spec, localClientFeatures(), inSession.join(" · ") || undefined)
	input.onConnecting?.()
	await handOver(ctx, tui, ssh, remote, attach)
	await afterLeave(ctx, keeper, remote, spec.name, notes)
}

/**
 * Reattach to a running tmux session. Returns "gone" when it ended after the
 * list was read, so the caller can show the list again.
 */
export async function attachSession(
	ctx: TeleportContext,
	target: WorkspaceTarget,
	session: { sessionName: string; cwd?: string },
	opts: ConnectingOption = {},
): Promise<"attached" | "gone"> {
	const tui = requireHandoffTui(ctx)
	const ssh = createRemoteSsh()
	const keeper = new TmuxKeeper(ssh)
	const progress = sessionProgress(ctx, "connect", target)
	let remote: RemoteTarget
	let running: boolean | undefined
	try {
		remote = (await connect(ctx, target, connectInput(ctx, target), progressCallbacks(ctx, progress))).remote
		try {
			running = await keeper.exists(remote, session.sessionName, ctx.signal)
		} catch (err) {
			if (ctx.signal?.aborted) throw err
			// Unknown: try the attach, which shows ssh's own error if it fails.
			running = undefined
		}
	} finally {
		progress.stop()
	}

	if (running === false) {
		warn(ctx, goneNotice(session.sessionName))
		return "gone"
	}

	const spec: StartSpec = {
		name: session.sessionName,
		cwd: session.cwd ?? "",
		resume: false,
		workspaceName: target.name,
	}
	opts.onConnecting?.()
	await handOver(ctx, tui, ssh, remote, keeper.attachCommand(spec, localClientFeatures()))
	await afterLeave(ctx, keeper, remote, session.sessionName, [])
	return "attached"
}
