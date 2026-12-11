/**
 * TUI adapter for remote sessions: kimchi runs in a tmux session in the
 * workspace (plain ssh without tmux), and the local terminal is handed to it
 * over ssh. The surface-free steps live in `./sessions/`.
 */

import { randomInt } from "node:crypto"
import { basename } from "node:path"
import type { WorkspaceCredentials, WorkspaceStatus } from "../../sandbox/cloud/types.js"
import { detectColorMode } from "../../terminal-bg-probe.js"
import { getSideChatHost, missingHarnessMembers } from "../side-chat/harness.js"
import { info, refuse, warn } from "../teleport/commands/errors.js"
import type { TeleportContext } from "../teleport/types.js"
import { createTeleportProgress, type TeleportProgress } from "../teleport/ui/progress.js"
import { type HandoffTui, runChildWithTTYHandoff } from "../teleport/ui/tty-handoff.js"
import { getKittyKeyboardSupport } from "../terminal-compat/keyboard-capability.js"
import type { WorkspaceTarget } from "./service.js"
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
import { type KeeperKind, type SessionKeeper, selectKeeper, TmuxKeeper } from "./sessions/keeper.js"
import { type PrepareResult, runPrepare } from "./sessions/prepare.js"
import { createRemoteSsh, type RemoteSsh, RemoteSshError, type RemoteTarget } from "./sessions/remote-ssh.js"
import type { ClientFeatures, StartSpec } from "./sessions/tmux.js"

const SESSION_NAME_MAX = 40
const SUFFIX_LENGTH = 6
const SUFFIX_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789"

export const PROGRESS_TITLE = "Remote workspace"
export const NOT_READY_MESSAGE = "The workspace did not start in time. Try again from /remote-workspace."
export const PREPARE_STEP = "Preparing the workspace"
export const NO_TMUX_NOTICE =
	"This workspace has no tmux 3.2+, so the session stops when you disconnect. Saved chats stay in the workspace."
export const LOCAL_TMUX_HINT = "You are inside tmux. If Shift+Enter fails, enable extended-keys in your local tmux."

const INTERACTIVE_ONLY = "/remote-workspace needs the interactive terminal."
const NO_CREDENTIALS = "No credentials configured. Run `kimchi` and sign in (API key or SSO)."

/** Wait copy for the progress overlay: only a hibernated workspace is resumed. */
export function wakeActivityLabel(status: WorkspaceStatus): string {
	if (status === "hibernated") return "Resuming remote workspace"
	if (status === "starting") return "Waiting for the workspace to start"
	return "Starting session"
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
	return `Left ${session} in ${workspace}. It keeps running. Open /remote-workspace to return.`
}

export function endedNotice(session: string, workspace: string): string {
	// A session may end before any chat was made, so the text does not claim one exists.
	return `Session ${session} in ${workspace} ended. To continue a saved chat, use + Resume a saved chat in /remote-workspace.`
}

export function goneNotice(session: string): string {
	return `Session ${session} is no longer running.`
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

/** Plain ssh prints every notice; tmux has room for one, so the first wins. */
function sessionNotice(kind: KeeperKind, lines: string[]): string | undefined {
	if (lines.length === 0) return undefined
	return kind === "plain" ? lines.join(" · ") : lines[0]
}

// Once per kimchi process: the hint does not change between sessions.
let localTmuxHintShown = false

/** For tests: show the local tmux hint again. */
export function resetLocalTmuxHint(): void {
	localTmuxHintShown = false
}

function takeLocalTmuxHint(): string[] {
	if (localTmuxHintShown || !process.env.TMUX) return []
	localTmuxHintShown = true
	return [LOCAL_TMUX_HINT]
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
				`/remote-workspace cannot reach the Kimchi screen in this build (missing ${missing.join(", ")}). Update kimchi.`,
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
		workspaceName: target.name,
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
	input: ConnectInput,
	cb: ConnectCallbacks,
): Promise<{ creds: WorkspaceCredentials; remote: RemoteTarget }> {
	let creds: WorkspaceCredentials
	try {
		creds = await connectWorkspace(input, cb)
	} catch (err) {
		if (err instanceof ConnectError) refuse(ctx, err.message)
		throw err
	}
	const remote: RemoteTarget = {
		workspaceId: input.workspaceId,
		workspaceName: input.workspaceName,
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
		refuse(ctx, err instanceof RemoteSshError ? `${prefix}: ${err.message}` : errorText(err))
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
		code = await runChildWithTTYHandoff({ cmd: argv.cmd, args: argv.args, env: argv.env, signal: ctx.signal, tui })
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

export interface StartSessionOptions {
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
	const progress = createTeleportProgress(ctx.ui, {
		title: PROGRESS_TITLE,
		activityLabel: wakeActivityLabel(target.status),
	})
	const cb = progressCallbacks(ctx, progress)
	let remote: RemoteTarget
	let prepared: PrepareResult
	let keeper: SessionKeeper
	let spec: StartSpec
	try {
		const connected = await connect(ctx, input, cb)
		remote = connected.remote
		await provisionWorkspace(input, connected.creds, cb)
		progress.step(PREPARE_STEP)
		prepared = await remoteStep(ctx, `Could not prepare ${target.name}`, () =>
			runPrepare(ssh, remote, resumeDir ? { existingDir: resumeDir } : plan?.clone, ctx.signal),
		)
		progress.complete("Workspace ready")
		if (!prepared.kimchiPath) refuse(ctx, `kimchi is not installed in ${target.name}. Open a shell (Enter) to check.`)

		keeper = selectKeeper(prepared.tmux, ssh)
		spec = {
			// The home folder name says nothing; a resumed chat gets a name that says what it is.
			name: newSessionName(resume ? "resume" : prepared.cwd),
			cwd: prepared.cwd,
			resume,
			workspaceName: target.name,
		}
		if (keeper.kind === "tmux") {
			progress.step("Starting session")
			await remoteStep(ctx, `Could not start session ${spec.name}`, () => keeper.create(remote, spec, ctx.signal))
			progress.complete("Session started")
		}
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
	// A warning, not info: it stays visible after the session ends and explains why it ended.
	if (keeper.kind === "plain") {
		warn(ctx, NO_TMUX_NOTICE)
		inSession.push(NO_TMUX_NOTICE)
	}
	const hint = takeLocalTmuxHint()
	notes.push(...hint)
	inSession.push(...hint)

	const attach = keeper.attachCommand(spec, localClientFeatures(), sessionNotice(keeper.kind, inSession))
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
): Promise<"attached" | "gone"> {
	const tui = requireHandoffTui(ctx)
	const ssh = createRemoteSsh()
	const keeper = new TmuxKeeper(ssh)
	const progress = createTeleportProgress(ctx.ui, {
		title: PROGRESS_TITLE,
		activityLabel: wakeActivityLabel(target.status),
	})
	let remote: RemoteTarget
	let running: boolean | undefined
	try {
		remote = (await connect(ctx, connectInput(ctx, target), progressCallbacks(ctx, progress))).remote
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
	const notes = takeLocalTmuxHint()
	await handOver(
		ctx,
		tui,
		ssh,
		remote,
		keeper.attachCommand(spec, localClientFeatures(), sessionNotice(keeper.kind, notes)),
	)
	await afterLeave(ctx, keeper, remote, session.sessionName, notes)
	return "attached"
}
