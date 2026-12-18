/**
 * Vitest global setup — point HOME/USERPROFILE and the XDG homes at a
 * per-file temp dir so no unit test can touch the developer's real home.
 * USERPROFILE is what os.homedir() reads on Windows (HOME is ignored there),
 * so per-test stubs that only set HOME are silent no-ops and test runs used
 * to write config/state into the real profile. The fake home is deleted when
 * the file's suite finishes.
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll } from "vitest"

const testHome = mkdtempSync(join(tmpdir(), "kimchi-test-home-"))

process.env.HOME = testHome
process.env.USERPROFILE = testHome
// Spec-default XDG locations so hardcoded ~/.config, ~/.local/share and
// ~/.cache fallbacks land in the same isolated places.
process.env.XDG_CONFIG_HOME = join(testHome, ".config")
process.env.XDG_DATA_HOME = join(testHome, ".local", "share")
process.env.XDG_CACHE_HOME = join(testHome, ".cache")
// The agent dir (models.json, auth.json) is overridable via
// KIMCHI_CODING_AGENT_DIR and developer shells commonly export it. Without
// this default, unit tests resolve the developer's REAL auth.json as a
// credential source (keyless code paths silently become authenticated).
// Per-test vi.stubEnv still wins over this default.
process.env.KIMCHI_CODING_AGENT_DIR = join(testHome, "agent")
// Behave like an ordinary session whose agent dir came from HOME (the marker
// holds the same path); tests of an explicit KIMCHI_CODING_AGENT_DIR clear it.
process.env.KIMCHI_CODING_AGENT_DIR_DERIVED = process.env.KIMCHI_CODING_AGENT_DIR
// Same hazard for the legacy PI_CODING_AGENT_DIR name some shells export;
// otherwise hydrate() imports the developer's real work-history journals
// into unit tests and background imports can stall past the hook timeout.
process.env.PI_CODING_AGENT_DIR = join(testHome, "agent-legacy")
// Claude Code exports CLAUDE_CONFIG_DIR, and the prompt loader reads the user's
// CLAUDE.md from it before the HOME fallback. Tests run from inside Claude Code
// would otherwise put the developer's real instructions into built prompts.
delete process.env.CLAUDE_CONFIG_DIR
// The web_fetch proxy hostname-CONNECT opt-in is exported by operators with
// the proxy they run, so a shell that drives the feature would otherwise flip
// the default-off expectations in the egress-policy tests. Per-test vi.stubEnv
// still wins over this scrub.
delete process.env.KIMCHI_WEB_FETCH_PROXY_HOSTNAME_CONNECT
// The enclosing harness exports git tracing hooks for commit attribution.
// The GIT_TRACE_REFS debug ref backend crashes some git binaries (a plain
// `git pack-refs --all` segfaults on broken builds), and traces from scratch
// repos pollute the developer's real attribution capture, so tests must not
// inherit any git tracer. Scrub by prefix so tracers added later are covered too.
for (const key of Object.keys(process.env)) {
	if (key.startsWith("GIT_TRACE") || key === "GIT_CURL_TRACE") delete process.env[key]
}

afterAll(() => {
	// Retry through transient Windows EBUSY; a leftover only costs temp space,
	// so warn instead of failing the suite.
	try {
		rmSync(testHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
	} catch (error) {
		console.warn(`[isolated-home] could not remove ${testHome}: ${error instanceof Error ? error.message : error}`)
	}
})
