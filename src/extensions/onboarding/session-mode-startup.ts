import type { ExtensionAPI, ExtensionContext, ExtensionFactory } from "@earendil-works/pi-coding-agent"
import { withCommandReplyScope } from "../../shared/command-reply-scope.js"
import { startFermentRun } from "../ferment-v3/command.js"
import sessionModeOnboardingExtension, { buildSessionModeLaunchContext } from "./session-mode.js"

export interface SessionModeStartupOptions {
	rawArgs: string[]
	nonInteractiveMode: boolean
	stdinIsTTY: boolean
	stdoutIsTTY: boolean
	configPath?: string
	now?: () => Date
	shouldSkip?: () => boolean
	startFerment?: (params: { pi: ExtensionAPI; ctx: ExtensionContext }) => void | Promise<void>
}

export function createSessionModeOnboardingForStartup(options: SessionModeStartupOptions): ExtensionFactory {
	const startFerment =
		options.startFerment ??
		(async ({ pi, ctx }) => {
			await withCommandReplyScope(ctx.sessionManager.getSessionId(), async () => {
				const objective = await ctx.ui.editor("What should /ferment build or fix?", "")
				if (objective !== undefined) await startFermentRun(pi, ctx, objective, "onboarding")
			})
		})

	return sessionModeOnboardingExtension({
		launchContext: buildSessionModeLaunchContext(options.rawArgs, {
			nonInteractiveMode: options.nonInteractiveMode,
			stdinIsTTY: options.stdinIsTTY,
			stdoutIsTTY: options.stdoutIsTTY,
		}),
		configPath: options.configPath,
		now: options.now,
		shouldSkip: options.shouldSkip,
		onOutcome: (outcome, ctx, pi) => {
			if (outcome === "ferment") return startFerment({ pi, ctx })
		},
	})
}
