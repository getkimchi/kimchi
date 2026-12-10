import { InteractiveMode } from "@earendil-works/pi-coding-agent"

/** Demo hosts set one or more of these. Production sessions without them keep every warning intact. */
export function isRemoteWorkspacePrototype(): boolean {
	return Boolean(
		process.env.KIMCHI_REMOTE_PROTOTYPE_PREFS ||
			process.env.KIMCHI_REMOTE_PROTOTYPE_ACCOUNT ||
			process.env.KIMCHI_REMOTE_PROTOTYPE_FOLDER ||
			process.env.KIMCHI_REMOTE_PROTOTYPE_STARTFOLDER ||
			process.env.KIMCHI_REMOTE_PROTOTYPE_CONNECTORS ||
			process.env.KIMCHI_REMOTE_PROTOTYPE_GIT_AUTH ||
			process.env.KIMCHI_REMOTE_PROTOTYPE_UX,
	)
}

/**
 * Keep the throwaway demo free of incidental user-environment notices (broken/duplicated personal skills and
 * the host's tmux key protocol). This is presentation-only: it does not change skill discovery or trust, disable
 * checks, change actual error handling, or save a quiet preference in the user's settings.
 *
 * A caller explicitly asking for verbose startup (`force: true`) still gets the full diagnostics through the
 * original method. All behavior outside the prototype env is delegated untouched.
 */
export function applyPrototypeQuietStartup(): void {
	// biome-ignore lint/suspicious/noExplicitAny: private upstream prototype, same guarded approach as the other prototype UI wrappers
	const proto = InteractiveMode.prototype as any
	if (
		proto.__kimchiPrototypeQuietStartupPatched ||
		typeof proto.checkTmuxKeyboardSetup !== "function" ||
		typeof proto.showLoadedResources !== "function"
	)
		return
	proto.__kimchiPrototypeQuietStartupPatched = true

	const checkTmuxKeyboardSetup = proto.checkTmuxKeyboardSetup
	proto.checkTmuxKeyboardSetup = function quietTmuxCheck(this: unknown) {
		if (isRemoteWorkspacePrototype()) return Promise.resolve(undefined)
		return checkTmuxKeyboardSetup.call(this)
	}

	const showLoadedResources = proto.showLoadedResources
	proto.showLoadedResources = function quietStartupDiagnostics(
		this: unknown,
		options: { force?: boolean; showDiagnosticsWhenQuiet?: boolean } | undefined,
	) {
		if (!isRemoteWorkspacePrototype()) return showLoadedResources.call(this, options)
		return showLoadedResources.call(this, { ...options, showDiagnosticsWhenQuiet: false })
	}
}
