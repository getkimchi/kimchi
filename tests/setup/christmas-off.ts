/**
 * Vitest global setup — keep unit tests hermetic against the Christmas season.
 *
 * Christmas mode auto-activates December 1–26, so tests that render seasonal
 * surfaces (logo, status line, spinner) would silently change behavior depending
 * on the real calendar date — a suite green in November and red in December.
 * Pin the season off unconditionally: tests that exercise Christmas mode set
 * `process.env.KIMCHI_XMAS = "on"` themselves, and setup runs once per file
 * before any test, so per-test assignments always win over this pin. Pinning
 * (not defaulting with `??=`) also neutralizes an ambient exported KIMCHI_XMAS
 * from a developer shell — that must never leak a calendar-dependent mode into
 * the whole suite.
 */
process.env.KIMCHI_XMAS = "off"
