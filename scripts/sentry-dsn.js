const DSN_PATTERN = /^https:\/\/[0-9a-f]+@[a-z0-9.-]+\/\d+$/i
const INVALID_DSN_MESSAGE = "KIMCHI_SENTRY_DSN is set but is not a Sentry DSN"

export function parseSentryDsn(value) {
	const dsn = value?.trim()
	if (!dsn) return undefined
	if (!DSN_PATTERN.test(dsn)) throw new Error(INVALID_DSN_MESSAGE)
	return dsn
}
