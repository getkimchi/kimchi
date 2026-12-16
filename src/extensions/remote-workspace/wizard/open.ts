import { randomUUID } from "node:crypto"
import { resolveEndpoints } from "../../../config.js"
import { withRawInputCapture } from "../../shared-input.js"
import type { TeleportContext } from "../../teleport/types.js"
import { createTeleportProgress } from "../../teleport/ui/progress.js"
import { withTodoCrowding } from "../../todos/widget.js"
import { withWorkingHidden } from "../../ui.js"
import { consoleSecretsUrl, consoleTemplatesNewUrl } from "../console-urls.js"
import { failureReason } from "../failure-reason.js"
import { createGitClient, type GitClient } from "../git-connect/client.js"
import { PROGRESS_TITLE } from "../new-session.js"
import { openUrlWithFallback } from "../open-url.js"
import type { RemoteWorkspaceService, WorkspaceTarget } from "../service.js"
import {
	type CreateEndedPayload,
	type FailureReason,
	type PublishRemoteWorkspaceEvent,
	REMOTE_WORKSPACE_EVENTS,
} from "../telemetry-events.js"
import { type CreateClient, createCreateClient } from "./create-client.js"
import { createCredentialsReloader, loadCredentials } from "./credentials.js"
import { defaultWorkspaceName } from "./default-name.js"
import { createErrorMessage, startErrorMessage } from "./errors.js"
import { runGitSignIn } from "./git-sign-in.js"
import {
	type CredentialsState,
	type GitAppsState,
	goToStep,
	initialWizardState,
	selectedSecretMappings,
	selectedSpec,
	type TemplatesState,
	type WizardState,
	withCredentials,
	withGitApps,
	withTemplates,
} from "./state.js"
import { WIZARD_STEPS } from "./steps.js"
import { createWizardComponent, type WizardExit } from "./wizard-component.js"
import { readWorkspaceFile } from "./workspace-file.js"

export type CreateWizardOutcome =
	| { kind: "cancelled" }
	/** The console was opened; nothing was created here. */
	| { kind: "handed-off" }
	| { kind: "created"; workspace: WorkspaceTarget; next: "session" | "shell" | "done" }

export const WIZARD_CANCEL_MESSAGE = "No workspace was created. Run /remote-workspaces when you're ready."
export const WIZARD_CANCEL_AFTER_FAILURE_MESSAGE =
	"The workspace may have been created. Check /remote-workspaces before you create another one."
export const TEMPLATE_CONSOLE_NEXT = "Create the template in the console, then run /remote-workspaces again."
/** True in both phases: Esc during the create call waits for it, and never undoes it. */
export const CREATE_PROGRESS_HINT = "Esc stops waiting. The workspace is still created."

export function createProgressHeader(name: string): string {
	return `Creating ${name}`
}

export const READY_CHOICES = ["Start a new session here", "Open a shell", "Done"] as const

export interface ShowWizardOptions {
	initial: WizardState
	templates: Promise<TemplatesState>
	gitApps: Promise<GitAppsState>
	credentials: Promise<CredentialsState>
	/** Loads the credentials again, after `r` or a sign-in. */
	loadCredentials: () => Promise<CredentialsState>
	onOpenSecrets: () => void
	gitClient: GitClient
}

/** Test seams. */
export interface CreateWizardDeps {
	client?: CreateClient
	gitClient?: GitClient
	newId?: () => string
	newName?: () => string
	showWizard?: (ctx: TeleportContext, options: ShowWizardOptions) => Promise<WizardExit>
}

function errorText(err: unknown): string {
	return err instanceof Error ? err.message : String(err)
}

function stillStartingMessage(name: string): string {
	return `Workspace "${name}" was created and is still starting. Open it later from /remote-workspaces.`
}

/** Mount the wizard in the editor slot, as the questionnaire does. */
function showWizard(ctx: TeleportContext, options: ShowWizardOptions): Promise<WizardExit> {
	const reloadCredentials = createCredentialsReloader(options.loadCredentials)
	return withTodoCrowding("remote-workspace-wizard", () =>
		withWorkingHidden(ctx, () =>
			withRawInputCapture(() =>
				ctx.ui.custom<WizardExit>((tui, theme, _kb, done) => {
					const component = createWizardComponent(
						tui,
						theme,
						{
							initial: options.initial,
							steps: WIZARD_STEPS,
							onOpenSecrets: options.onOpenSecrets,
							reloadCredentials,
							signInGit: (app, signal, update) =>
								runGitSignIn(
									{
										client: options.gitClient,
										ui: ctx.ui,
										// The sign-in made a new credential.
										onConnected: () => reloadCredentials(update),
									},
									app,
									ctx.signal ? AbortSignal.any([signal, ctx.signal]) : signal,
									update,
								),
							subscribe: (update) => {
								void options.templates.then((templates) =>
									update((state) => (state.templates.status === "loading" ? withTemplates(state, templates) : state)),
								)
								void options.gitApps.then((git) =>
									update((state) => (state.git.status === "loading" ? withGitApps(state, git) : state)),
								)
								void options.credentials.then((credentials) =>
									update((state) =>
										state.credentials.status === "loading" ? withCredentials(state, credentials) : state,
									),
								)
							},
						},
						done,
					)
					const signal = ctx.signal
					const cancel = () => done({ kind: "cancel" })
					if (signal?.aborted) cancel()
					else signal?.addEventListener("abort", cancel, { once: true })
					return {
						...component,
						dispose: () => {
							component.dispose()
							signal?.removeEventListener("abort", cancel)
						},
					}
				}),
			),
		),
	)
}

type CreateResult =
	| { kind: "ready"; workspace: WorkspaceTarget }
	/** The create call failed: show the wizard again with this error. */
	| { kind: "retry"; message: string; reason: FailureReason }
	/** The workspace exists but is not usable yet; the user was told. */
	| { kind: "stopped"; reason: FailureReason }

/** Holds the raw input capture: without it, the global Ctrl+C listener sees the key first and can quit kimchi. */
function createAndWait(
	ctx: TeleportContext,
	client: CreateClient,
	id: string,
	state: WizardState,
): Promise<CreateResult> {
	return withRawInputCapture(() => createAndWaitCaptured(ctx, client, id, state))
}

async function createAndWaitCaptured(
	ctx: TeleportContext,
	client: CreateClient,
	id: string,
	state: WizardState,
): Promise<CreateResult> {
	const name = state.name.trim()
	const templateName = state.template?.kind === "template" ? state.template.template.name : undefined
	const abort = new AbortController()
	const signal = ctx.signal ? AbortSignal.any([abort.signal, ctx.signal]) : abort.signal
	const progress = createTeleportProgress(ctx.ui, {
		title: PROGRESS_TITLE,
		header: createProgressHeader(name),
		hint: CREATE_PROGRESS_HINT,
		onCancel: () => {
			progress.setCancelling()
			abort.abort()
		},
	})

	try {
		progress.step("Creating workspace")
		await client.create({
			id,
			name,
			templateName,
			spec: selectedSpec(state),
			secretMappings: selectedSecretMappings(state),
		})
		progress.complete("Workspace created")
	} catch (err) {
		progress.stop()
		return { kind: "retry", message: createErrorMessage(err), reason: failureReason(err) }
	}

	try {
		// Esc during the PUT cannot undo it; the workspace exists from here on.
		signal.throwIfAborted()
		await client.waitUntilReady(id, signal, () => progress.step("Starting workspace"))
		progress.complete("Workspace ready")
	} catch (err) {
		progress.stop()
		if (signal.aborted) ctx.ui.notify(stillStartingMessage(name), "info")
		else ctx.ui.notify(startErrorMessage(err), "warning")
		return { kind: "stopped", reason: failureReason(err, signal) }
	}
	progress.stop()
	return { kind: "ready", workspace: { id, name, status: "active" } }
}

/**
 * Create a workspace in the terminal: name, template, connections and
 * credentials, then create, wait until it is ready, and ask what to do next.
 */
export async function openCreateWizard(
	ctx: TeleportContext,
	service: RemoteWorkspaceService,
	opts: { firstWorkspace: boolean; publish?: PublishRemoteWorkspaceEvent },
	deps: CreateWizardDeps = {},
): Promise<CreateWizardOutcome> {
	const { orgId } = await service.identity()
	const client =
		deps.client ?? createCreateClient({ credentials: () => ctx.credentials, endpoint: ctx.endpoint, orgId })
	const gitClient =
		deps.gitClient ??
		createGitClient({
			credentials: () => ctx.credentials,
			endpoint: ctx.endpoint,
			orgId,
			webAppUrl: resolveEndpoints().webAppUrl,
		})
	const show = deps.showWizard ?? showWizard
	// Start loading now; the template step shows "Loading templates…" until this settles.
	const templates = client.listTemplates(ctx.signal).then(
		(items): TemplatesState => ({ status: "loaded", items }),
		(err): TemplatesState => ({ status: "failed", message: errorText(err) }),
	)
	const gitApps = gitClient.listApps(ctx.signal).then(
		(apps): GitAppsState => ({ status: "loaded", apps }),
		(err): GitAppsState => ({ status: "failed", message: errorText(err) }),
	)
	const reloadCredentials = () => loadCredentials(client, ctx.signal)
	const credentials = reloadCredentials()
	const onOpenSecrets = () => {
		void openUrlWithFallback(ctx.ui, consoleSecretsUrl(orgId), { what: "the credentials page" })
	}
	const createIndex = WIZARD_STEPS.findIndex((step) => step.id === "create")

	// One id for every retry: a failed create may still have made the workspace.
	const id = (deps.newId ?? randomUUID)()
	let failedAttempts = 0
	let lastFailure: FailureReason | undefined
	const publishEnd = (payload: Omit<CreateEndedPayload, "failedAttempts">) =>
		opts.publish?.(REMOTE_WORKSPACE_EVENTS.CREATE_ENDED, { ...payload, failedAttempts })
	let state = initialWizardState({
		firstWorkspace: opts.firstWorkspace,
		name: (deps.newName ?? defaultWorkspaceName)(),
		// Read once: the Default row and the create must agree on the same values.
		workspaceFile: readWorkspaceFile(ctx.cwd),
	})
	opts.publish?.(REMOTE_WORKSPACE_EVENTS.CREATE_STARTED, { firstWorkspace: opts.firstWorkspace })
	while (true) {
		const exit = await show(ctx, {
			initial: state,
			templates,
			gitApps,
			credentials,
			loadCredentials: reloadCredentials,
			onOpenSecrets,
			gitClient,
		})
		const lastStep = exit.state && WIZARD_STEPS[exit.state.stepIndex]?.id
		if (exit.kind === "cancel") {
			publishEnd({ result: "cancelled", lastStep, reason: lastFailure })
			ctx.ui.notify(failedAttempts > 0 ? WIZARD_CANCEL_AFTER_FAILURE_MESSAGE : WIZARD_CANCEL_MESSAGE, "info")
			return { kind: "cancelled" }
		}
		if (exit.kind === "open-templates-console") {
			publishEnd({ result: "template_console", lastStep, reason: lastFailure })
			await openUrlWithFallback(ctx.ui, consoleTemplatesNewUrl(orgId), {
				what: "the Kimchi console",
				next: TEMPLATE_CONSOLE_NEXT,
			})
			return { kind: "handed-off" }
		}

		const result = await createAndWait(ctx, client, id, exit.state)
		if (result.kind === "retry") {
			failedAttempts++
			lastFailure = result.reason
			// Keep every answer; only the error is new.
			state = { ...goToStep(exit.state, createIndex, WIZARD_STEPS), createError: result.message }
			continue
		}
		if (result.kind === "stopped") {
			publishEnd({ result: "created", lastStep, ready: false, reason: result.reason, workspaceId: id })
			return { kind: "cancelled" }
		}
		publishEnd({ result: "created", lastStep, ready: true, workspaceId: id })

		const choice = await ctx.ui.select(`Workspace "${result.workspace.name}" is ready`, [...READY_CHOICES])
		const next = choice === READY_CHOICES[0] ? "session" : choice === READY_CHOICES[1] ? "shell" : "done"
		return { kind: "created", workspace: result.workspace, next }
	}
}
