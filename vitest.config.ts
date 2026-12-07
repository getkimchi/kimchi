import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, URL } from "node:url"
import { defineConfig } from "vitest/config"

const stubPath = fileURLToPath(new URL("./src/__mocks__/earendil-clipboard-image.js", import.meta.url))

export default defineConfig({
	test: {
		// Ignore git worktree copies used for bench/repro runs so targeted test
		// commands don't execute the same suite multiple times.
		exclude: [
			"**/node_modules/**",
			"**/dist/**",
			"**/cypress/**",
			"**/.{idea,git,github,output,temp}/**",
			"**/{karma,rollup,webpack,vite,vitest,jest,ava,babel,nyc,cypress,tsup,build}.config.*",
			"**/.tui-test/**",
			".worktrees/**",
			// Temporary source staging for Linux binary validation. It contains
			// copies of this repo's tests, not an independent suite.
			".kimchi/docs/remote-binary-build/**",
			// TUI E2E suites run through the dedicated tui-test CLI (one file per
			// process, via `pnpm run test:e2e:tui` / scripts/run-tui-e2e.js) —
			// their test framework communicates over the worker IPC channel and
			// collides with vitest's fork-pool protocol (the deterministic
			// "Unexpected call to process.send()" crash). Never run them inside
			// plain vitest; skip them here so a bare `vitest run` from the root
			// cannot trip over them.
			"tests/e2e/**",
			// DAP real-adapter integration tests run through their dedicated script
			// (`pnpm run test:dap-integration`) — they spawn real debug adapters
			// (dlv, js-debug, debugpy) whose subprocesses are starved under the
			// parallel worker load of a full run: js-debug flushes the debuggee's
			// final stdout several seconds after the terminated event, which no
			// reasonable drain window can absorb while every core is busy. CI
			// machines don't install the adapters, so the suite skips there anyway.
			// The glob is rooted with ** so it matches both an explicit filter
			// (path relative to the config root) and a `--dir src` crawl (paths
			// relative to the crawl root).
			"**/extensions/dap/integration.test.ts",
		],
		// Per-file isolated home: os.homedir() reads USERPROFILE on Windows and
		// ignores HOME, so per-test HOME stubs alone don't protect the real profile.
		// Relies on the default isolate: true, which reruns the setup for each file.
		setupFiles: [
			"./tests/setup/isolated-home.ts",
			"./tests/setup/work-ledger.ts",
			"./tests/setup/event-loop-jitter.ts",
			"./tests/setup/bash-parser.ts",
		],
		// Once per run, before any file: the resources postinstall generates (tests/setup/generated-resources.ts).
		globalSetup: ["./tests/setup/generated-resources.ts"],
		env: {
			// Memory drain jitter (start + retry-round) adds real wall-clock waits of
			// up to 5-10s; worker-level tests would hit their timeouts. Tests that
			// exercise the delays set them explicitly.
			KIMCHI_MEMORY_DRAIN_START_JITTER_MS: "0",
			KIMCHI_MEMORY_RETRY_ROUND_DELAY_MS: "0",
			// Pin locale so toLocaleString() produces consistent comma-separated
			// numbers across developer machines and CI regardless of system locale.
			LANG: "en_US.UTF-8",
			// Clear any external PI_PACKAGE_DIR override so upstream theme file
			// resolution uses its own package detection inside tests rather than
			// following a stale install prefix.
			PI_PACKAGE_DIR: "",
			// Unit tests instantiate the MCP extension, and pi-mcp-adapter reaches
			// the OS credential store through @napi-rs/keyring. Point the keyring
			// bridge (src/extensions/mcp/keyring-require-bridge.ts) at a throwaway
			// file-backed store so no unit test touches the developer's real login
			// keychain — accessing items created by the installed kimchi binary from
			// an unsigned test process pops a blocking macOS keychain ACL dialog and
			// stalls the first test in a fresh worker by ~10s. Tests that need a
			// known store still override per-test via vi.stubEnv.
			KIMCHI_MCP_E2E_KEYRING_DIR: mkdtempSync(join(tmpdir(), "kimchi-test-keyring-")),
		},
		alias: {
			// The deep-import path used in clipboard-read.ts is not in the package's
			// exports map, so Vite cannot resolve it normally. Map it to a stub file
			// so vi.mock() can target it without a "missing specifier" error.
			"@earendil-works/pi-coding-agent/dist/utils/clipboard-image.js": stubPath,
		},
		server: {
			deps: {
				// The bridge library ships TypeScript source (no JS build), so Vite
				// must transform it instead of externalizing it like a normal
				// node_modules package. A RegExp (not a bare string, which is
				// normalized to a node_modules/ prefix that a linked checkout does
				// live under) matches the package both as a link: checkout and as a
				// registry/git install under .pnpm.
				inline: [/kimchi-bridge/],
			},
		},
		// The protocol's timestamp codec uses Temporal, which Node exposes behind
		// its harmony flag before it exposes it natively (Bun supplies it directly).
		execArgv: ["--harmony-temporal"],
		// Isolate test files to prevent mock leakage between tests
		pool: "forks",
		// Cap the fork pool. The default (one fork per CPU core) spawns a dozen-plus full Node
		// processes on a modern laptop — each holding the transformed suite in memory, and (as
		// observed) lingering after the run finishes until the system runs out of RAM. Four
		// workers match a standard CI runner, keep local memory bounded, and still leave the
		// 500+ test files comfortably parallel. Per-invocation overrides (e.g. the pre-pr
		// workflow's --maxWorkers=1) take priority over this.
		maxWorkers: 4,
	},
})
