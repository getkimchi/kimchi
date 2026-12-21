/**
 * Vitest global setup — keep unit tests hermetic against the Christmas season.
 *
 * Christmas mode auto-activates December 1–26, so tests that render seasonal
 * surfaces (logo, status line, spinner) would silently change behavior depending
 * on the real calendar date — a suite green in November and red in December.
 * Pin the season off by default; tests that exercise Christmas mode set
 * `process.env.KIMCHI_XMAS = "on"` themselves (env is read at call time, so a
 * later assignment always wins over this default).
 */
process.env.KIMCHI_XMAS ??= "off"
