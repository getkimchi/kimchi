declare const __KIMCHI_SENTRY_DSN__: string | undefined

/**
 * The Sentry project reports go to, embedded from KIMCHI_SENTRY_DSN when the
 * binary is built. Source runs and builds without that variable stay dark.
 * Never read process.env here: a user's run-time environment must not be able
 * to redirect reports to a different destination.
 */
export const SENTRY_DSN: string | undefined =
	typeof __KIMCHI_SENTRY_DSN__ === "string" && __KIMCHI_SENTRY_DSN__ !== "" ? __KIMCHI_SENTRY_DSN__ : undefined
