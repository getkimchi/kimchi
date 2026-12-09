import { execSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

/** Repo root, resolved from this file's location (src/extensions/prompt-construction/)
 *  so the contract test is independent of the process working directory. */
const REPO_ROOT = resolve(fileURLToPath(new URL("../../../", import.meta.url)))

function readSource(relativePath: string): string {
	return readFileSync(resolve(REPO_ROOT, relativePath), "utf8")
}

interface BlockRegistrar {
	file: string
	owner: string
	blockId: string
	expectedStability: "static" | "dynamic"
	reason: string
	/** Volatile-store imports that are allowed in a static block's file.
	 *  Use sparingly and document why the imported code is not used by the
	 *  block's render path. */
	allowedVolatileImports?: { modulePath: string; reason: string }[]
}

/** Canonical registry of every system-prompt block in src/extensions.
 *
 *  Adding a new block requires an entry here. The test fails if the source
 *  contains a `createSystemPromptBlocks(` call for a block not listed, so
 *  authors must consciously classify their block as static (cache-friendly)
 *  or dynamic (expected to change during a session).
 */
const KNOWN_REGISTRARS: BlockRegistrar[] = [
	{
		file: "src/extensions/todos/prompt-block.ts",
		owner: "todos",
		blockId: "todo-guidance",
		expectedStability: "static",
		reason:
			"todo guidance is constant; live todo state lives in the transient context event " +
			"(state-markdown.ts, non-registrar) and the ferment supplement is split out into " +
			"its own dynamic block, so this file carries zero volatile imports",
	},
	{
		file: "src/extensions/todos/ferment-prompt-block.ts",
		owner: "todos",
		blockId: "todo-guidance-ferment",
		expectedStability: "dynamic",
		reason:
			"ferment todo supplement appears only while a ferment is active; " +
			"id sorts immediately after the base todo-guidance block in the assembled prompt",
	},
	{
		file: "src/extensions/ferment-v3/index.ts",
		owner: "ferment-v3",
		blockId: "ferment-run",
		expectedStability: "dynamic",
		reason: "the research-gate block is present only while a V3 run is working",
	},
	{
		file: "src/extensions/ferment/index.ts",
		owner: "ferment",
		blockId: "ferment-planning-block",
		expectedStability: "dynamic",
		reason: "ferment planner supplement legitimately changes with ferment lifecycle status",
	},
	{
		file: "src/extensions/permissions/index.ts",
		owner: "permissions",
		blockId: "plan-mode-supplement",
		expectedStability: "dynamic",
		reason: "plan mode supplement is intentionally shown only when plan permission mode is active",
	},
	{
		file: "src/extensions/behaviours/rules-block.ts",
		owner: "behaviours",
		blockId: "rules",
		expectedStability: "static",
		reason:
			"baseline behaviour rules are a constant computed once from the behaviour manifest; " +
			"kept separate from the dynamic triggered:* registrar so the file can be held to zero volatile symbols",
	},
	{
		file: "src/extensions/agents-rules/index.ts",
		owner: "agents-rules",
		blockId: "rules",
		expectedStability: "dynamic",
		reason:
			"rule set depends on .agents/rules/ discovery at session start and re-discovers on " +
			"re-fired session_start events (reload/new/fork/resume), so the block content is " +
			"per-session stable but legitimately changes across sessions; glob-matched rules are " +
			"steer-delivered (never late-rendered into the prompt), so no mid-session cache invalidation",
	},
	{
		file: "src/extensions/behaviours/wiring.ts",
		owner: "behaviours",
		blockId: "triggered:*",
		expectedStability: "dynamic",
		reason:
			"triggered behaviour bodies load/unload based on runtime signals; render is source- and " +
			"flag-aware — session-loaded bodies render their block from turn 0 (stable after the first " +
			"build), standing: true bodies render on every load path (explicit opt-in accepting the " +
			"one-time cache invalidation), and default tool-loaded bodies never render a block at all " +
			"(steer-delivered, re-steered after compaction) so they cannot invalidate the prompt cache",
	},
	{
		file: "src/extensions/lsp.ts",
		owner: "lsp",
		blockId: "lsp-tools",
		expectedStability: "dynamic",
		reason:
			"LSP block reflects the detected servers for the current working directory; it can " +
			"also appear mid-session on lazy activation (a project materializing after session start) — " +
			"still dynamic, causing the accepted one-time cache re-miss at the next prompt rebuild",
	},
	{
		file: "src/extensions/dap.ts",
		owner: "dap",
		blockId: "dap-*",
		expectedStability: "dynamic",
		reason:
			"dap-tools + 6 language skill blocks are detection- and state-gated: the tools block appears " +
			"when a debug adapter is discovered in cwd, language skills appear once their adapter is " +
			"activated at session start, so visibility legitimately changes during a session",
	},
]

/** Modules that hold per-turn or per-action mutable session state.
 *
 *  Static system-prompt blocks must not import from these modules. Dynamic
 *  blocks may import from them only when the resulting variability is
 *  intentional and bounded (e.g. ferment lifecycle, permission mode).
 *
 *  Each entry covers the relative and src-rooted spellings used by registrars
 *  in src/extensions so an import is caught however it is written. */
const VOLATILE_STORE_MODULES = [
	"../todos/store",
	"./store",
	"src/extensions/todos/store",
	"../ferment/state",
	"./state",
	"src/extensions/ferment/state",
	"../ferment/todo-sync",
	"./todo-sync",
	"src/extensions/ferment/todo-sync",
]

const VOLATILE_SYMBOLS = [
	"getActive(",
	"isLoaded(",
	"getRuntimePermissionMode(",
	"Date.now(",
	"Math.random(",
	"randomUUID(",
]

function hasBlockRegistration(source: string, owner: string, blockId: string): boolean {
	// Match createSystemPromptBlocks(pi, "owner").register(...) or similar.
	const ownerPattern = new RegExp(`createSystemPromptBlocks\\([^)]+,\\s*["']${owner}["']\\s*\\)`)
	if (!ownerPattern.test(source)) return false

	if (blockId.includes("*")) {
		// Wildcard prefix match, e.g. triggered:* — the source may use a
		// template literal (`triggered:${b.name}`) instead of a quoted string.
		const prefix = blockId.replace("*", "")
		return source.includes(`id: "${prefix}`) || source.includes(`id: \`${prefix}`)
	}

	return source.includes(`id: "${blockId}"`)
}

function hasImport(source: string, modulePath: string): boolean {
	// Import statements in this repo use explicit `.js` extensions; match the
	// base path with an optional `.js` suffix.
	const escaped = modulePath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
	return new RegExp(`from\\s+["']${escaped}(?:\\.js)?["']`).test(source)
}

function fileExists(relativePath: string): boolean {
	try {
		readSource(relativePath)
		return true
	} catch {
		return false
	}
}

/** Return every call site of createSystemPromptBlocks in src/extensions. */
function scanForUnregisteredRegistrars(): { file: string; owner: string }[] {
	// Vitest runs in Node, so we can use the real file system via a shell call.
	// execSync is allowed here because this is a test-time diagnostic, not a
	// source-code dependency.
	const raw = execSync(
		`grep -R "createSystemPromptBlocks(" src/extensions --include="*.ts" -l | grep -v ".test.ts" | sort`,
		{ encoding: "utf8", cwd: REPO_ROOT },
	)
	const files = raw.split("\n").filter(Boolean)
	const unregistered: { file: string; owner: string }[] = []
	for (const file of files) {
		const source = readSource(file)
		// Extract owner strings: createSystemPromptBlocks(pi, "owner")
		const matches = source.matchAll(/createSystemPromptBlocks\([^)]+,\s*["']([^"']+)["']\s*\)/g)
		for (const match of matches) {
			const owner = match[1]
			const known = KNOWN_REGISTRARS.some((r) => r.file === file && r.owner === owner)
			if (!known) {
				unregistered.push({ file, owner })
			}
		}
	}
	return unregistered
}

describe("system-prompt block cache contract (source)", () => {
	it("has an entry for every createSystemPromptBlocks registrar", () => {
		const unregistered = scanForUnregisteredRegistrars()
		expect(unregistered).toEqual([])
	})

	for (const registrar of KNOWN_REGISTRARS) {
		describe(`${registrar.file} → ${registrar.owner}/${registrar.blockId}`, () => {
			it("is still registered", () => {
				expect(fileExists(registrar.file)).toBe(true)
				const source = readSource(registrar.file)
				expect(hasBlockRegistration(source, registrar.owner, registrar.blockId)).toBe(true)
			})

			if (registrar.expectedStability === "static") {
				it("does not import volatile session stores", () => {
					const source = readSource(registrar.file)
					const allowed = new Map((registrar.allowedVolatileImports ?? []).map((a) => [a.modulePath, a.reason]))
					for (const modulePath of VOLATILE_STORE_MODULES) {
						if (allowed.has(modulePath)) continue
						expect(hasImport(source, modulePath), `static block should not import from ${modulePath}`).toBe(false)
					}
				})

				it("does not call volatile runtime symbols", () => {
					const source = readSource(registrar.file)
					for (const symbol of VOLATILE_SYMBOLS) {
						expect(source, `static block should not call ${symbol}`).not.toContain(symbol)
					}
				})
			}
		})
	}

	it("keeps the todos system-prompt block static and reintroducing todo-state impossible by omission", () => {
		const promptBlock = readSource("src/extensions/todos/prompt-block.ts")
		const fermentBlock = readSource("src/extensions/todos/ferment-prompt-block.ts")
		const index = readSource("src/extensions/todos/index.ts")

		expect(promptBlock).toContain('id: "todo-guidance"')
		expect(promptBlock).not.toContain('id: "todo-state"')
		expect(promptBlock).not.toContain("registerTodoStateBlock")
		// The static block must not re-grow a ferment-state branch — that is
		// what the dynamic supplement block is for.
		expect(promptBlock).not.toContain("getActive")
		// The removed before_agent_start fallback must stay removed: a silent
		// patch would mask block-pipeline regressions these tests exist to catch.
		expect(promptBlock).not.toContain("appendTodoPromptBlockIfMissing")
		expect(index).not.toContain("appendTodoPromptBlockIfMissing")

		expect(fermentBlock).toContain('id: "todo-guidance-ferment"')

		expect(index).toContain("registerTodoStatePersistence(pi)")
		expect(index).toContain("registerFermentTodoPromptBlock(pi)")
		expect(index).not.toContain("registerTodoStateBlock")
	})

	it("delivers dynamic state via persist-on-change, never via tail-push", () => {
		const contextState = readSource("src/extensions/todos/context-state.ts")
		const lifecycleContext = readSource("src/extensions/ferment/lifecycle-context.ts")
		const stateMarkdown = readSource("src/extensions/todos/state-markdown.ts")
		const todosIndex = readSource("src/extensions/todos/index.ts")

		// Persist-on-change: state blocks are written to session history via
		// sendMessage, so they join the growing stable prefix. The machinery is
		// shared; each registrar wires its customType + render source into it.
		const sharedPersistence = readSource("src/extensions/state-block-persistence.ts")
		expect(sharedPersistence).toContain("pi.sendMessage")
		expect(sharedPersistence).toContain("isStateBlockEntry")
		expect(contextState).toContain("registerStateBlockPersistence")
		expect(contextState).toContain("renderTodoStateMarkdown")
		expect(lifecycleContext).toContain("registerStateBlockPersistence")

		// Tail-push ban: no writes to the message array inside a context handler.
		// The context handlers in these files are strip-only (drop superseded
		// copies of persisted blocks) — appending state blocks at the request
		// tail permanently poisons the provider cache breakpoint.
		expect(contextState).not.toContain("messages.push")
		expect(contextState).not.toContain("event.messages.push")
		expect(lifecycleContext).not.toContain("messages.push")
		expect(lifecycleContext).not.toContain("event.messages.push")
		expect(sharedPersistence).not.toContain("messages.push")
		expect(sharedPersistence).not.toContain("event.messages.push")

		// The todos index wires persistence, not transient injection.
		expect(todosIndex).toContain("registerTodoStatePersistence(pi)")
		expect(todosIndex).not.toContain("registerTodoContextState")

		// The renderer lives outside any registrar file so the static
		// import guard above can be strict (zero allowlisted exceptions).
		expect(stateMarkdown).toContain("renderTodoStateMarkdown")

		// The persisted block is a pure function of the store: no volatile
		// staleness counters, no wall-clock.
		expect(stateMarkdown).not.toContain("getToolCallsSinceTodoWrite")
		expect(stateMarkdown).not.toContain("getTurnsSinceStepTodoWrite")
		expect(stateMarkdown).not.toContain("Date.now(")
	})
})
