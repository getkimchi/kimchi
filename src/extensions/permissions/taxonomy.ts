import type { ParsedBash, Redirect, Stage, Word } from "./bash-model.js"
import { MAX_NESTING_DEPTH, parseBash } from "./bash-parser.js"
import { decodeAnsiC, emptyWord } from "./bash-words.js"
import { evaluateWords, hasLongOption, specHasRules } from "./read-only-programs/args.js"
import {
	getProgramSpec,
	REGISTRY_UNSAFE_ENV_NAMES,
	REGISTRY_UNSAFE_ENV_PREFIXES,
} from "./read-only-programs/registry.js"
import type { ToolCategory } from "./types.js"

export const FILE_TOOLS = new Set(["read", "write", "edit", "ls", "grep", "find"])

export const SHELL_EVALUATORS = ["sh", "bash", "dash", "zsh", "ksh"] as const

export function executableName(token: string): string {
	const name = token.split(/[\\/]/).at(-1)?.toLowerCase() ?? ""
	return name.endsWith(".exe") ? name.slice(0, -4) : name
}

export function matchesVersionedExecutable(executable: string, basenames: readonly string[]): boolean {
	return basenames.some((basename) => {
		if (!executable.startsWith(basename)) return false
		const version = executable.slice(basename.length)
		return version === "" || /^\d+(?:\.\d+)*$/.test(version)
	})
}

const STATIC_CATEGORIES: Record<string, ToolCategory> = {
	read: "readOnly",
	skill: "readOnly",
	grep: "readOnly",
	find: "readOnly",
	ls: "readOnly",
	edit: "write",
	write: "write",
	bash: "execute",
	// LSP tools: read-only inspection vs. write-capable rename.
	lsp_diagnostics: "readOnly",
	lsp_hover: "readOnly",
	lsp_definition: "readOnly",
	lsp_references: "readOnly",
	lsp_rename: "write",
	// These inspect a stopped session without executing or mutating the target.
	debug_locals: "readOnly",
	debug_backtrace: "readOnly",
	// daemon + daemon_control spawn/manage session-surviving processes —
	// same risk class as bash (execute), so they inherit the same
	// permission-mode treatment. (bash_control is `unknown` upstream;
	// daemon tools are classified explicitly rather than inheriting that.)
	daemon: "execute",
	daemon_control: "execute",
	web_search: "readOnly",
	web_fetch: "readOnly",
	questionnaire: "readOnly",
	workflow_submit_result: "readOnly",
	workflow_submit_questions: "readOnly",
	submit_agent_report: "readOnly",
	confirm_todos: "readOnly",
	list_past_sessions: "readOnly",
	read_session: "readOnly",
}

const READ_ONLY_NAME_HINT = /^(read|get|list|search|query|describe|find|grep|ls|loki_|view|show)/i

// Verbs at the start of an underscore-separated segment that signal a read-only
// operation on namespaced MCP direct tools like `jetbrains_get_all_open_file_paths`
// or `supabase_list_tables`. We require an exact segment-position match (not a
// substring) to avoid false positives — e.g. server names that happen to contain
// `get` should not flip the classification.
const READ_ONLY_VERB_SEGMENTS = new Set([
	"read",
	"get",
	"list",
	"search",
	"query",
	"describe",
	"find",
	"grep",
	"ls",
	"view",
	"show",
	"preview",
	"inspect",
])

function hasReadOnlyVerbSegment(toolName: string): boolean {
	const lower = toolName.toLowerCase()
	if (!lower.includes("_")) return false
	// Skip the first segment (typically the server/namespace prefix) so a
	// namespace called "list" or "get" doesn't blanket-mark every tool
	// underneath it as read-only. Verbs in any subsequent segment count.
	const segments = lower.split("_")
	for (let i = 1; i < segments.length; i++) {
		if (READ_ONLY_VERB_SEGMENTS.has(segments[i])) return true
	}
	return false
}

export function classifyTool(toolName: string): ToolCategory {
	const lower = toolName.toLowerCase()
	if (lower in STATIC_CATEGORIES) return STATIC_CATEGORIES[lower]

	if (toolName.startsWith("mcp__")) {
		const last = toolName.split("__").pop() ?? ""
		if (READ_ONLY_NAME_HINT.test(last)) return "readOnly"
		return "unknown"
	}

	if (READ_ONLY_NAME_HINT.test(toolName)) return "readOnly"
	// MCP direct tools (with toolPrefix: "server") arrive flattened to a single
	// underscore-separated name. Inspect post-prefix verb segments so they're
	// not all stranded as "unknown" in plan mode.
	if (hasReadOnlyVerbSegment(toolName)) return "readOnly"
	return "unknown"
}

export function isReadOnlyTool(toolName: string): boolean {
	return classifyTool(toolName) === "readOnly"
}

// Programs that look read-only but accept a flag that executes code or writes
// files (`-exec`, `--output`, `system()` in awk, etc.). These are allowed only
// if every argument passes a program-specific safety check.
//
// Dashed flags that make a program print its version or usage and exit:
// `node --version`, `python3 -V`, `git --version`, `gh --version`,
// `java -version`. Only exact, non-path-qualified program names count
// (`./script.sh --help` does not), and only for known programs — `bash -v`
// is verbose mode, not a version query: the shell reads and executes stdin.
// Bare words (`version`, `help`) are never covered; for many programs they
// name a file or a mutating subcommand.
const VERSION_HELP_FLAGS = new Set(["--version", "-V", "-version", "--help", "-h"])
// Known programs whose version/help flags print and exit. Interpreters whose
// `-v` is verbose/REPL mode (bash, sh, python3, lua, …) deliberately stay out.
const VERSION_QUERY_PROGRAMS = new Set(["node", "bun", "deno", "rustc", "python3", "python", "java", "tsc", "gh"])
// Programs whose `-v` shorthand is a version query that prints and exits.
const VERSION_V_SHORTHAND_PROGRAMS = new Set(["node", "bun", "deno", "npm", "pnpm"])

function isVersionQuery(program: string, args: string[]): boolean {
	// Exact names only: path-qualified or relative programs (`./x`,
	// `/usr/bin/sudo`) never borrow the rule.
	if (program.includes("/")) return false
	const known =
		getProgramSpec(program) !== undefined ||
		Object.hasOwn(READ_ONLY_SUBCOMMANDS, program) ||
		VERSION_QUERY_PROGRAMS.has(program)
	if (!known) return false
	const allowV = VERSION_V_SHORTHAND_PROGRAMS.has(program)
	return args.every((a) => VERSION_HELP_FLAGS.has(a) || (allowV && a === "-v"))
}

// Flags that take a separate value token when they appear BEFORE a git
// subcommand (`git -C <dir> status`, `git -c key=val diff`). `=`-attached
// forms (`--git-dir=<dir>`) are single tokens and need no special handling.
const GIT_GLOBAL_VALUE_FLAGS = new Set(["--git-dir", "--work-tree", "--namespace", "--super-prefix"])
// Git-config read flags that may legitimately follow the key (git permutes
// them before the operand list; verified against git 2.x): they never write.
// Everything else after the key is positional — see the config gate.
const GIT_CONFIG_POST_KEY_READ_FLAGS = new Set([
	"--bool",
	"--int",
	"--bool-or-int",
	"--path",
	"--null",
	"--fixed-value",
	"--show-names",
	"--show-origin",
	"--show-scope",
	"-z",
])

// Git never tracks a path named `.git`, so repo content cannot plant one.
// Any other git dir could hold a config with a command-running value.
const GIT_DIR_SAFE_VALUE = /(^|\/)\.git\/?$/

const GIT_EXEC_LONG_OPTIONS = ["open-files-in-pager", "ext-diff", "textconv", "filters", "upload-pack", "receive-pack"]
const GIT_EXACT_LONG_OPTIONS = new Set(["text"])

function gitLongTyped(token: string): string | undefined {
	if (!token.startsWith("--") || token.length === 2) return undefined
	const equals = token.indexOf("=")
	return token.slice(2, equals === -1 ? undefined : equals)
}

function gitHasLongOption(token: string, name: string): boolean {
	const typed = gitLongTyped(token)
	// getopt and git choose an exact option before considering abbreviations,
	// so the real, safe --text option never means --textconv.
	if (typed === undefined || GIT_EXACT_LONG_OPTIONS.has(typed)) return false
	return hasLongOption(typed, name)
}

const KUBECTL_CONFIG_READ_ACTIONS = new Set(["view", "get-contexts", "get-clusters", "get-users", "current-context"])

const RESTRICTED_PROGRAMS: Record<string, (args: string[]) => boolean> = {
	// git: global options may precede the subcommand (`git -C <dir> status`,
	// `git --no-pager log`), so they are skipped before the subcommand is
	// matched against READ_ONLY_SUBCOMMANDS.git. A few subcommands carry write
	// vectors the wildcard map cannot express and are gated here first:
	// `config key value` writes .git/config (and values like core.fsmonitor
	// name a command git later executes), `fetch` without --dry-run updates
	// local refs, diff-family `--output` writes files, `reflog
	// expire/delete` destroys history, and stash pop/apply/drop/clear mutate
	// the stash and the working tree.
	git: (args) => {
		let i = 0
		while (i < args.length) {
			const a = args[i]
			if (!a.startsWith("-")) break
			// `-c` / `--config-env` inject config whose values can name a
			// command git later executes (core.fsmonitor, core.sshCommand,
			// diff.external, gpg.program, …) — always refused. `-p` /
			// `--paginate` runs the configured pager, `--exec-path` relocates
			// where git finds external subcommands.
			if (a === "-c" || gitHasLongOption(a, "config-env")) return false
			if (a === "-p" || a === "--paginate") return false
			// Attached `-cVALUE` is invalid usage in git but there is no valid
			// global flag that starts with lowercase -c, so refuse it anyway.
			if (a.startsWith("-c") && a !== "-C") return false
			if (gitHasLongOption(a, "exec-path")) return false
			if (gitHasLongOption(a, "git-dir")) {
				const equals = a.indexOf("=")
				const value = equals === -1 ? args[i + 1] : a.slice(equals + 1)
				if (value === undefined || !GIT_DIR_SAFE_VALUE.test(value)) return false
				i += equals === -1 ? 2 : 1
				continue
			}
			if (a === "-C" || GIT_GLOBAL_VALUE_FLAGS.has(a)) i += 2
			else i++
		}
		const sub = args[i]
		if (sub === undefined) return true // bare `git` (or only global flags) prints usage
		const subArgs = args.slice(i + 1)

		// Flags that run an external program or pager in any allowed
		// subcommand: `git grep -O cmd`, `--open-files-in-pager`,
		// `--ext-diff`, `--textconv`, `--filters`. Git accepts unambiguous
		// long-option prefixes, and a short-option bundle may contain -O.
		if (subArgs.some((a) => /^-[^-]*O/.test(a) || GIT_EXEC_LONG_OPTIONS.some((name) => gitHasLongOption(a, name))))
			return false

		if (subArgs.some((a) => gitHasLongOption(a, "output"))) return false
		// `git config key value` writes; read forms carry at most one bare
		// operand (`git config user.name`, `git config --get x`, `git config
		// --list`). -e opens an editor; --add/--unset(–-all)/--replace-all and
		// the section operations write.
		if (sub === "config") {
			if (
				subArgs.some(
					(a) =>
						a === "-e" ||
						a === "--edit" ||
						a === "--add" ||
						a === "--unset" ||
						a === "--unset-all" ||
						a === "--replace-all" ||
						a === "--rename-section" ||
						a === "--remove-section",
				)
			)
				return false
			// Count bare operands: `--` ends flag parsing, a lone `-` IS an
			// operand (the value in `git config user.name -`), and
			// --file/--blob/--default consume a value that is not an operand.
			// Once the key (the first bare operand) has been seen, git treats
			// everything after it as the value: unknown dash tokens are STORED
			// (`git config credential.helper -f` writes `helper = -f`), only
			// known inert read flags still permute. So after the key, skipping
			// any dash token as a "flag" miscounts a write as a read.
			let bare = 0
			for (let j = 0; j < subArgs.length; j++) {
				const a = subArgs[j]
				if (a === "--") {
					bare += subArgs.length - j - 1
					break
				}
				if (a === "-f" || a === "--file" || a === "--blob" || a === "--default") {
					if (bare > 0) {
						bare++ // after the key, only inert read flags survive — see below
						continue
					}
					j++ // flag value, not an operand
					continue
				}
				if (a.startsWith("--file=") || a.startsWith("--blob=") || a.startsWith("--default=")) {
					if (bare > 0) bare++
					continue
				}
				if (a.startsWith("-") && a !== "-") {
					if (bare > 0 && !GIT_CONFIG_POST_KEY_READ_FLAGS.has(a) && !a.startsWith("--type=")) bare++
					continue
				}
				bare++
			}
			return bare <= 1
		}
		// `git fetch` updates local refs; only --dry-run is a pure read.
		if (sub === "fetch") return subArgs.includes("--dry-run")
		// `git help -w/-i` opens a browser/info viewer — process side effects.
		if (sub === "help") return !subArgs.some((a) => a === "-w" || a === "--web" || a === "-i" || a === "--info")
		// `git reflog expire/delete` destroys reflog history.
		if (sub === "reflog") return subArgs[0] !== "expire" && subArgs[0] !== "delete"
		// Only the listing forms of stash are read-only. Bare `git stash` is
		// `git stash push` (it stashes and resets the worktree), so only
		// `list`/`show` pass; pop/apply/drop/clear mutate.
		if (sub === "stash") return subArgs[0] === "list" || subArgs[0] === "show"

		const allowedSubs = READ_ONLY_SUBCOMMANDS.git
		const actions = allowedSubs instanceof Set || !Object.hasOwn(allowedSubs, sub) ? undefined : allowedSubs[sub]
		if (actions === undefined) return false
		if (actions === "*") return true
		const action = subArgs[0]
		return action !== undefined && actions.includes(action)
	},
	kubectl: (args) => {
		// kubectl uses pflag, which does not support prefix matching. Only exact flag
		// names matter. Reject any form of --kubeconfig:
		// - `--kubeconfig=<file>`: starts with `--kubeconfig=`
		// - `--kubeconfig <file>`: exact match followed by a value
		for (const arg of args) {
			if (arg === "--kubeconfig" || arg.startsWith("--kubeconfig=")) {
				return false
			}
		}
		// `config` also writes (set, use-context, delete-*), so check the action.
		// A missing action or a flag in its place is refused.
		if (args[0] === "config") return args[1] !== undefined && KUBECTL_CONFIG_READ_ACTIONS.has(args[1])
		return subcommandSetAllows("kubectl", args[0])
	},
	// Handlers replace the READ_ONLY_SUBCOMMANDS lookup, so fall back to the Set.
	npm: (args) => !isAuditFix(args) && subcommandSetAllows("npm", args[0]),
	pnpm: (args) => !isAuditFix(args) && subcommandSetAllows("pnpm", args[0]),
}

/** True only when the program uses the Set form and the Set has the subcommand. */
function subcommandSetAllows(program: string, sub: string | undefined): boolean {
	const allowedSubs = Object.hasOwn(READ_ONLY_SUBCOMMANDS, program) ? READ_ONLY_SUBCOMMANDS[program] : undefined
	return allowedSubs instanceof Set && sub !== undefined && allowedSubs.has(sub)
}

/** `audit fix` writes package files. The fix may come after other flags. */
function isAuditFix(args: string[]): boolean {
	return args[0] === "audit" && args.slice(1).some((a) => a === "fix" || a === "--fix" || a.startsWith("--fix="))
}

// Programs where only specific subcommands are read-only.
/** Allowed subcommands for a program in plan mode.
 *  Two shapes are supported:
 *  - `Set<string>` (legacy): the first subcommand must be in the set; sub-sub-
 *    commands are NOT checked. Used directly by programs such as `yarn`. `npm`,
 *    `pnpm` and `kubectl` have RESTRICTED_PROGRAMS handlers that add their own
 *    checks and fall back to the Set. Fits subcommands that have no
 *    mutation-capable sub-sub-commands worth distinguishing, OR where the team
 *    has accepted the trade-off.
 *  - `Record<subcommand, string[] | "*">` (fine-grained): the first subcommand
 *    must be a key, then `tokens[2]` is matched against the array, or the value
 *    `"*"` allows any sub-sub-command. Absent sub-sub-command (e.g. bare
 *    `gh pr`) is blocked. Used by CLIs whose parent commands have both safe
 *    and unsafe children (e.g. `gh pr`, `glab mr`), or where a single
 *    subcommand needs sub-sub-command scoping (e.g. `git worktree` →
 *    `list`-only while all other git subcommands are wildcarded).
 */
const READ_ONLY_SUBCOMMANDS: Record<string, Set<string> | Record<string, string[] | "*">> = {
	// git uses the fine-grained Record form (not the legacy Set) so that
	// `worktree` can be scoped to read-only actions only. All other
	// subcommands use the `"*"` wildcard, which short-circuits before the
	// tokens[2] check — preserving the exact same behavior as the old Set
	// (any sub-sub-command allowed, including bare `git status`).
	//
	// `worktree` is scoped because `git worktree add`/`remove`/`move`
	// mutate the filesystem (create/delete/relocate directories on disk),
	// unlike e.g. `git branch <name>` which is a local, easily-reversible
	// ref operation already accepted as a trade-off.
	git: {
		status: "*",
		log: "*",
		diff: "*",
		show: "*",
		branch: "*",
		remote: "*",
		"ls-files": "*",
		"ls-tree": "*",
		"ls-remote": "*",
		"rev-parse": "*",
		describe: "*",
		blame: "*",
		tag: "*",
		worktree: ["list"],
		shortlog: "*",
		fsck: "*",
		"verify-pack": "*",
		"count-objects": "*",
		"for-each-ref": "*",
		"show-ref": "*",
		"symbolic-ref": "*",
		"name-rev": "*",
		"rev-list": "*",
		// Read-only search/plumbing used heavily by code-review workflows.
		grep: "*",
		"merge-base": "*",
		"cat-file": "*",
		cherry: "*",
		"check-ignore": "*",
		"check-attr": "*",
		"check-mailmap": "*",
		"diff-tree": "*",
		"diff-files": "*",
		"diff-index": "*",
		"range-diff": "*",
		var: "*",
		"verify-commit": "*",
		"verify-tag": "*",
		version: "*",
	},
	go: new Set(["version"]),
	npm: new Set(["list", "ls", "view", "info", "search", "outdated", "audit"]),
	yarn: new Set(["list", "info", "why", "audit", "--version", "-v"]),
	pnpm: new Set(["list", "ls", "view", "info", "outdated", "audit"]),
	pip: new Set(["list", "show", "search", "freeze", "--version"]),
	cargo: new Set(["tree", "search", "--version"]),
	docker: new Set(["ps", "images", "logs", "inspect", "version", "info"]),
	kubectl: new Set([
		"get",
		"describe",
		"logs",
		"top",
		"version",
		"config",
		"cluster-info",
		"api-resources",
		"api-versions",
		"explain",
	]),
	// `gh` and `glab` use the fine-grained form (per-sub-sub-command
	// allowlist) because both CLIs have mutation-capable sub-sub-commands
	// under each parent (e.g. `gh pr create`, `glab mr create`, `gh repo
	// delete`, `glab ci run`). Plan mode has no classifier gate, so anything
	// past `isReadOnlyBashCommand` runs without a prompt — a coarse
	// parent-level allowlist would let those mutations through.
	//
	// Sub-sub-commands not listed under a parent (e.g. `gh pr checkout`) are
	// BLOCKED. To widen, add to the relevant sub-sub-command array.
	//
	// The matcher inspects `tokens[2]` only — sub-sub-sub-commands and flags
	// are not considered. If a parent has both safe and unsafe sub-sub-
	// sub-commands (e.g. `glab cluster agent list` vs `glab cluster agent
	// uninstall`), the parent is omitted entirely to avoid over-broad
	// allowance.
	//
	// Intentionally NOT included as parents at all:
	//   - `gh api` / `glab api`: thin HTTP wrappers that can mutate.
	//   - `gh browse` / `gh codespace`: process side effects (browser, VM).
	//   - `glab cluster`: nested sub-sub-sub-commands include mutations
	//      (e.g. `agent uninstall`); wildcards would be over-broad.
	gh: {
		pr: ["view", "list", "diff", "checks", "status"],
		issue: ["view", "list", "status"],
		repo: ["view", "list"],
		run: ["view", "list", "watch"],
		workflow: ["view", "list"],
		release: ["view", "list"],
		auth: ["status"],
		config: ["list", "get"],
		extension: ["list", "search"],
		gist: ["list", "view"],
		status: "*",
		search: "*",
	},
	glab: {
		mr: ["list", "view", "diff"],
		"merge-request": ["list", "view", "diff"],
		issue: ["list", "view"],
		repo: ["list", "view"],
		project: ["list", "view"],
		ci: ["list", "view", "status", "trace", "lint"],
		pipeline: ["list", "view", "status", "trace"],
		release: ["list", "view"],
		snippet: ["list", "view"],
		variable: ["list", "get"],
		auth: ["status"],
		config: ["get", "list"],
		user: "*",
		status: "*",
		search: "*",
	},
	// gcloud uses the fine-grained form because most groups have both safe
	// and unsafe sub-sub-commands. The matcher inspects tokens[2] only, so
	// for gcloud's three-level structure (`gcloud <group> <resource> <action>`)
	// the safety distinction lives at tokens[3] — beyond the matcher's reach.
	// Parents whose sub-sub-commands include mutations (e.g. `container clusters`
	// has both `list` and `get-credentials`/`delete`) are omitted entirely,
	// following the same rule as `glab cluster`.
	//
	// Intentionally NOT included:
	//   - `artifacts`: `docker` → tokens[2] allows `images delete` etc.
	//   - `container`: `clusters` → allows `get-credentials` (writes kubeconfig)
	//      and `delete` (destroys clusters).
	//   - `compute`: `instances`/`zones` → allows `delete`/`start`/`stop`.
	//   - `auth configure-docker`: writes docker credential helper config.
	gcloud: {
		auth: ["list"],
		config: ["get-value", "list"],
		projects: ["list", "describe"],
		services: ["list"],
	},
}

export function restrictedProgramNames(): string[] {
	return [...Object.keys(RESTRICTED_PROGRAMS), ...Object.keys(READ_ONLY_SUBCOMMANDS)]
}

// Programs that must never run — even when gated behind rules — because the
// damage is instant and irreversible (root privilege escalation, disk wipes,
// fork bombs). Anything caught here bypasses the classifier and all allow
// rules; to run one of these, switch out of plan/auto mode.
const HARD_BLOCK_PROGRAMS = new Set(["sudo", "su", "shutdown", "reboot", "halt", "poweroff", "mkfs"])
const HARD_BLOCK_PROGRAM_PATTERN = new RegExp(`\\b(?:${[...HARD_BLOCK_PROGRAMS].join("|")})\\b`)

// `>` / `>>` targets that are allowed because they discard or duplicate
// existing streams rather than creating persistent state.
const READ_ONLY_REDIRECT_TARGETS = new Set(["/dev/null", "/dev/stdout", "/dev/stderr"])

// Root-adjacent paths that are never safe to `rm -rf` recursively.
const DANGEROUS_RM_PATHS = /^(\/$|\/\*$|~$|~\/|\/(bin|sbin|etc|usr|var|lib|boot|root|home|opt|proc|sys|dev)(\/|$))/

function isHardBlockedSegment(segment: Segment): boolean {
	const tokens = segment.tokens
	const program = tokens[0]
	if (!program) return false
	if (HARD_BLOCK_PROGRAMS.has(program)) return true
	if (program === "rm" && isDangerousRmSegment(tokens)) return true
	return program === "dd" && tokens.some((t) => t.startsWith("of=/dev/"))
}

function isHardBlockedParsed(parsed: ParsedBash): boolean {
	for (const stage of allCommands(parsed)) {
		if (isHardBlockedSegment(commandStageSegment(stage))) return true
	}
	return false
}

export function isHardBlockedBash(command: string): boolean {
	// Fork bomb is a shell-syntax pattern, not a program invocation.
	if (/:\(\)\s*\{/.test(command)) return true

	const parsed = parseBash(command)
	if (!parsed) {
		if (HARD_BLOCK_PROGRAM_PATTERN.test(command) || HARD_BLOCK_PROGRAM_PATTERN.test(decodeAnsiCQuotes(command))) {
			return true
		}
		return looseCommandTokens(command).some((tokens) => isHardBlockedSegment({ ...emptySegment(), tokens }))
	}
	return isHardBlockedParsed(parsed)
}

const LOOSE_SEPARATOR = /\|\|?|&&?|;|\n|\$\(|`|[<>]\(|[(){}]/
const LOOSE_KEYWORDS = new Set(["!", "if", "then", "else", "elif", "while", "until", "do", "time", "exec"])

// `$'\x72m'` is `rm` to bash, so the raw text must be decoded before matching.
function decodeAnsiCQuotes(command: string): string {
	return command.replace(/\$'((?:[^'\\]|\\[\s\S])*)'/g, (_quote, content: string) => decodeAnsiC(content).text)
}

// The parser refuses `x+=1` and `x[1]=a`, so this fallback must still skip
// them to reach the program.
const LOOSE_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=/

// Kimchi refuses some syntax that bash runs, so a failed parse must not hide
// commands from deny rules and hard blocks. This split over-matches on purpose:
// each fragment is checked as if it were a command.
function looseCommandTokens(command: string): string[][] {
	return decodeAnsiCQuotes(command)
		.split(LOOSE_SEPARATOR)
		.flatMap((fragment) => {
			const tokens = fragment
				.replace(/\\\n/g, "")
				.replace(/["'\\]/g, "")
				.split(/\s+/)
				.filter((token) => token.length > 0)
			let start = 0
			while (start < tokens.length && (LOOSE_KEYWORDS.has(tokens[start]) || LOOSE_ASSIGNMENT.test(tokens[start]))) {
				start++
			}
			const rest = tokens.slice(start)
			return rest.length > 0 ? [rest] : []
		})
}

/**
 * Returns true if the command contains top-level `&&`, `||`, or `;` operators.
 * Pipes (`|`) do NOT make a command compound for this purpose — they are a
 * single data-flow pipeline and are already handled by isReadOnlyBashCommand.
 */
export function isCompoundCommand(command: string): boolean {
	return isCompoundParsed(command, parseBash(command))
}

function isCompoundParsed(command: string, parsed: ParsedBash | null): boolean {
	if (!parsed) return /&&|\|\||[;\n]/.test(command)
	if (command.endsWith("\n")) return true
	if (parsed.statements.some((statement) => ["&&", "||", ";", "\n"].includes(statement.next))) return true
	// Assignment-only statements have no source range in the model. Their
	// presence still proves a separator when another statement follows them.
	if (parsed.assignments.length > 0 && parsed.statements.length > 0) return true
	return parsed.assignments.length > 1 || (parsed.assignments.length > 0 && command.includes(";"))
}

/**
 * Split a compound command into individual subcommands.
 * Only splits on `&&`, `||`, `;` and newlines, not on pipes.
 * Each returned statement is its trimmed exact source text.
 */
export function splitCompoundCommand(command: string): string[] | null {
	const parsed = parseBash(command)
	if (!isCompoundParsed(command, parsed)) return null
	if (!parsed) {
		// Keep the old lenient split for malformed compound input. Permission
		// decisions still use the poison segment from parseCommandSegments.
		return command
			.split(/&&|\|\||[;\n]/)
			.map((part) => part.trim())
			.filter((part) => part.length > 0)
	}
	const statements = parsed.statements.map((statement) => statement.source.trim()).filter((source) => source.length > 0)
	if (parsed.assignments.length === 0) return statements

	// Assignment-only statements have no model source. Keep each gap between
	// known statements whole so separators inside substitutions are not split.
	const parts: string[] = []
	let cursor = 0
	const cleanGap = (gap: string): string =>
		gap
			.trim()
			.replace(/^(?:(?:&&|\|\||[;\n])\s*)+/, "")
			.replace(/(?:\s*(?:&&|\|\||[;\n]))+$/, "")
			.trim()
	for (const statement of parsed.statements) {
		let index = cursor
		let gap = ""
		let nestedAssignment: boolean | null = false
		while (true) {
			index = command.indexOf(statement.source, index)
			if (index === -1) return null
			gap = cleanGap(command.slice(cursor, index))
			nestedAssignment = gap === "" ? false : nestedAssignmentOnly(gap)
			if (nestedAssignment !== null) break
			// This match is inside an unrecognized prefix, not a statement boundary.
			index++
		}
		if (gap && nestedAssignment) parts.push(gap)
		const source = statement.source.trim()
		if (source) parts.push(source)
		cursor = index + statement.source.length
	}
	const tail = cleanGap(command.slice(cursor))
	const nestedAssignment = tail === "" ? false : nestedAssignmentOnly(tail)
	if (nestedAssignment === null) return null
	if (tail && nestedAssignment) parts.push(tail)
	return parts
}

// Null means the gap is not assignment-only and cannot prove a statement boundary.
function nestedAssignmentOnly(source: string): boolean | null {
	const parsed = parseBash(source)
	if (!parsed || parsed.statements.length > 0 || parsed.assignments.length === 0) return null
	return parsed.assignments.some((assignment) => assignment.value.nested.length > 0)
}

// Canonical first-segment tokens. parseCommandSegments already strips leading
// FOO=bar assignments, shell-tokenizes (dropping quotes), and collapses whitespace.
// Env-STRIPPING: used by extractBashProgram and the hard-block / read-only /
// bare-rule-auto-rewrite callers, where env-transparency is correct. The
// remembered-rule scope/match pair uses rememberedScopeTokens instead, which
// PRESERVES env.
export function bashCommandTokens(command: string): string[] {
	return firstSegmentTokens(command)
}

export function extractBashProgram(command: string): { program: string; subcommand: string | undefined } {
	const tokens = bashCommandTokens(command)
	return { program: tokens[0] ?? "", subcommand: tokens[1] }
}

// One leading `KEY=value` assignment (value may be double/single-quoted or a
// bareword) plus its trailing whitespace. Capture group 1 is the assignment.
const LEADING_ENV_ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*))\s+/

// Split a command into its leading `KEY=value` env assignments (verbatim, value
// included) and the remainder. The shell applies these assignments at execution,
// so for remembered-rule scope/matching they are part of what was approved and
// are preserved (unlike parseCommandSegments, which strips them).
export function splitLeadingEnv(command: string): { env: string[]; rest: string } {
	let rest = command.trim()
	const env: string[] = []
	let match = rest.match(LEADING_ENV_ASSIGNMENT)
	while (match) {
		env.push(match[1])
		rest = rest.slice(match[0].length)
		match = rest.match(LEADING_ENV_ASSIGNMENT)
	}
	return { env, rest }
}

// Normalized first-segment tokens for remembered-rule scope and matching: leading
// env assignments are PRESERVED (key and value), and quotes/whitespace are
// normalized via parseCommandSegments. Returns [] when there is no program token
// (empty, env-only, or backtick-poisoned). Distinct from bashCommandTokens, which
// strips env for hard-block / read-only / auto-rewrite callers where
// env-transparency is correct.
export function rememberedScopeTokens(command: string): string[] {
	const { env, rest } = splitLeadingEnv(command)
	// Run-time word values and nested commands never widen an allow rule.
	const parsed = parseCommand(command)
	if (parsed.model ? hasUnknownOrNested(parsed.model) : hasUnparsedSubstitution(command)) return []
	// The old parser ignored a leading separator left after an env-only part.
	// Keep that scope-only leniency without changing parseCommandSegments.
	const scopeRest = rest.replace(/^(?:&&|\|\||;)\s*/, "")
	let tokens = parseCommandSegments(scopeRest)[0]?.tokens ?? []
	if (tokens.length === 0) {
		// Splitting a quoted env value can leave an unmatched quote. Remove
		// those leftover delimiters only for this legacy scope fallback; normal
		// segment parsing stays strict.
		const withoutQuotes = scopeRest.replace(/['"]/g, "")
		if (withoutQuotes !== scopeRest) tokens = parseCommandSegments(withoutQuotes)[0]?.tokens ?? []
	}
	if (tokens.length === 0) return []
	return [...env, ...tokens]
}

// Canonical command form for each top-level segment that `parseCommandSegments`
// resolves (split on `| ; && ||`), with env assignments dropped and quotes/
// whitespace normalized. Used by DENY matching, which checks every segment so a
// denied program behind a pipe still blocks. (allow matching stays single-segment
// via rememberedScopeTokens — it must not widen an approval to a piped tail.)
// Deny traverses nested commands independently of the public top-level
// segment compatibility shape. Path-qualified names remain unnormalized.
export function bashSegmentForms(command: string): string[] {
	const parsed = parseBash(command)
	if (!parsed) return looseCommandTokens(command).map((tokens) => tokens.join(" "))
	const forms: string[] = []
	for (const stage of allCommands(parsed)) {
		const form = commandStageSegment(stage).tokens.join(" ")
		if (form) forms.push(form)
	}
	return forms
}

// Programs that are pure output filters: they consume stdin, emit stdout, and
// can neither execute code nor write files. Only these may be normalized away
// as trailing pipe stages. Excluded on purpose: awk/sed/perl (can execute
// code), sort (can write files or execute a compressor), uniq/tee (write
// files), xargs (executes), sh/bash (execute).
export const OUTPUT_FILTER_PROGRAMS = new Set(["tail", "head", "wc", "grep", "cut", "tr", "jq"])

/**
 * When `command` is a pipeline whose every stage after the head is a
 * whitelisted output filter (and the head carries no operators beyond an
 * `fd>&fd` merge like `2>&1`), returns the head with its env prefix preserved
 * and the filter tail dropped (`npm install 2>&1 | tail -40` → `npm install`).
 * Otherwise returns null. This lets a remembered allow rule for the head match
 * LLM-generated piped reruns (models habitually append `2>&1 | tail -N`)
 * WITHOUT widening allow matching to arbitrary pipe tails: `| sh`, `| tee`
 * still produce no canonical form and therefore cannot match a broad scope.
 */
export function stripTrailingOutputFilters(command: string): string | null {
	if (!command.includes("|") || isCompoundCommand(command)) return null
	const parsed = parseCommand(command)
	if (!parsed.model || hasUnknownOrNested(parsed.model)) return null

	const segments = parsed.segments
	if (segments.length < 2) return null

	const [head, ...filters] = segments
	// The head may carry only fd-dup redirects (`2>&1`); file redirects or
	// other operators mean the tail filter is not what bounded the output.
	if (head.tokens.length === 0) return null
	if (head.ops.some((op) => !(op.op === ">&" && op.target && /^[0-9]+$/.test(op.target)))) return null

	for (const stage of filters) {
		if (stage.ops.length > 0) return null
		if (stage.tokens.length === 0 || !OUTPUT_FILTER_PROGRAMS.has(stage.tokens[0])) return null
	}

	const { env } = splitLeadingEnv(command)
	return [...env, ...head.tokens].join(" ")
}

// Env keys that can execute code or inject config into an otherwise read-only
// command (GIT_PAGER spawns a pager, GIT_SSH_COMMAND wraps ssh, GIT_CONFIG_*
// sets fsmonitor etc., LD_PRELOAD/BASH_ENV run code, HOME/XDG_* relocate
// config so an attacker-controlled .gitconfig can inject core.fsmonitor).
// Any leading assignment with one of these prefixes/names blocks read-only
// classification.
const UNSAFE_ENV_NAMES = new Set([
	"HOME",
	// PATH/IFS hijack command resolution and word splitting themselves.
	"PATH",
	"IFS",
	"NODE_OPTIONS",
	"LESSOPEN",
	"LESSCLOSE",
	"BASH_ENV",
	"MANPAGER",
	"PAGER",
	"EDITOR",
	"VISUAL",
	"ENV",
	"SHELL",
	// Program option-injection / config-relocation env vars for tools on the
	// allowlist (kubeconfig can invoke an exec credential plugin; docker host
	// redirects the client).
	"KUBECONFIG",
	"DIFF_OPTIONS",
	"DOCKER_HOST",
	"CLOUDSDK_CONFIG",
])
const UNSAFE_ENV_PREFIXES = ["GIT_", "LD_", "DYLD_", "XDG_", "SSH_", "PYTHON", "PERL"]

function isUnsafeEnvAssignment(assignment: string): boolean {
	const eq = assignment.indexOf("=")
	const key = (eq === -1 ? assignment : assignment.slice(0, eq)).toUpperCase()
	return (
		UNSAFE_ENV_NAMES.has(key) ||
		REGISTRY_UNSAFE_ENV_NAMES.has(key) ||
		UNSAFE_ENV_PREFIXES.some((prefix) => key.startsWith(prefix)) ||
		REGISTRY_UNSAFE_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))
	)
}

// Effects that per-part checks cannot see once a compound command is split:
// unsafe env and expansions that can become flags for programs with rules.
export function hasHiddenShellEffects(command: string): boolean {
	const parsed = parseBash(command)
	if (!parsed) return command.includes("$(") || command.includes("`")
	if (hasUnsafeEnvNames(parsed)) return true
	for (const stage of allCommands(parsed)) {
		const segment = commandStageSegment(stage)
		const program = segment.tokens[0]
		const spec = getProgramSpec(program)
		if (program !== undefined && Object.hasOwn(READ_ONLY_SUBCOMMANDS, program) && segment.expansion.param) return true
		if (!spec?.acceptUnknown && hasArgumentRules(program) && hasUnsafeExpansion(segment)) return true
	}
	return false
}

function hasUnsafeEnvNames(parsed: ParsedBash): boolean {
	if (parsed.assignments.some((assignment) => isUnsafeEnvAssignment(assignment.name))) return true
	for (const statement of parsed.statements) {
		for (const stage of statement.stages) {
			if (stage.kind === "complex" && hasUnsafeEnvNames(stage.inner)) return true
			if (stage.kind === "command" && stage.env.some((assignment) => isUnsafeEnvAssignment(assignment.name)))
				return true
			if (stageWords(stage).some((word) => word.nested.some(hasUnsafeEnvNames))) return true
		}
	}
	return false
}

// One predicate for both expansion gates, so a program with argument rules
// cannot be gated in one place and missed in the other.
function hasArgumentRules(program: string | undefined): boolean {
	if (!program) return false
	if (Object.hasOwn(RESTRICTED_PROGRAMS, program)) return true
	const spec = getProgramSpec(program)
	return spec !== undefined && specHasRules(spec)
}

export function isReadOnlyBashCommand(command: string): boolean {
	if (isHardBlockedBash(command)) return false
	if (hasHiddenShellEffects(command)) return false
	const parsed = parseBash(command)
	return parsed !== null && isParsedReadOnly(parsed, 0)
}

function isParsedReadOnly(parsed: ParsedBash, depth: number): boolean {
	if (depth > MAX_NESTING_DEPTH) return false
	if (
		parsed.statements.length === 0 &&
		parsed.assignments.every((assignment) => assignment.value.nested.length === 0)
	) {
		return false
	}
	for (const assignment of parsed.assignments) {
		if (isUnsafeEnvAssignment(assignment.name) || !wordNestedReadOnly(assignment.value, depth)) return false
	}
	for (const statement of parsed.statements) {
		if (statement.next === "&") return false
		for (const stage of statement.stages) {
			if (stage.kind === "command") {
				if (!isCommandStageReadOnly(stage, depth)) return false
				continue
			}
			if (statement.stages.length !== 1 || stage.node !== "test_command") return false
			const testStage = singleBracketTestStage(stage)
			if (!testStage || !isCommandStageReadOnly(testStage, depth)) return false
		}
	}
	return true
}

function wordNestedReadOnly(word: Word, depth: number): boolean {
	return word.nested.every((nested) => isParsedReadOnly(nested, depth + 1))
}

function isRedirectReadOnly(redirect: Redirect, depth: number): boolean {
	if (redirect.target && !wordNestedReadOnly(redirect.target, depth)) return false
	if ((redirect.op === ">" || redirect.op === ">>") && redirect.target) {
		return READ_ONLY_REDIRECT_TARGETS.has(redirect.target.text)
	}
	if (redirect.op === ">&") return redirect.fdTarget !== undefined
	if (redirect.op === "<") return redirect.target !== null
	return false
}

function hasUnsafeExpansion(segment: Segment): boolean {
	const spec = getProgramSpec(segment.tokens[0])
	const { param, brace, globs } = segment.expansion
	// Every option of `git check-mailmap` is read-only, so a glob that starts
	// with `[` cannot turn into a dangerous flag there. Other git subcommands keep the rule.
	const bracketOk = segment.tokens[0] === "git" && segment.tokens[1] === "check-mailmap"
	const hasLeadingGlob = globs.some(
		(glob) =>
			glob.startsWith("*") || glob.startsWith("?") || (glob.startsWith("[") && !bracketOk) || glob.startsWith("-"),
	)
	const hasGlobWithOperandLimit = spec !== undefined && spec.maxOperands !== undefined && globs.length > 0
	return param || brace || hasLeadingGlob || hasGlobWithOperandLimit
}

function isCommandStageReadOnly(stage: CommandStage, depth: number): boolean {
	for (const assignment of stage.env) {
		if (isUnsafeEnvAssignment(assignment.name) || !wordNestedReadOnly(assignment.value, depth)) return false
	}
	if (!stage.words.every((word) => wordNestedReadOnly(word, depth))) return false
	if (!stage.redirects.every((redirect) => isRedirectReadOnly(redirect, depth))) return false

	const programWord = stage.words[0]
	if (!programWord || programWord.unknown) return false
	const program = programWord.text
	const words = stage.words.slice(1)
	// The argv bash passes to the program. Segment tokens also hold redirect
	// words, so `git <log push` would read as `git log push` there.
	const args = words.map((word) => word.text)
	const segment = commandStageSegment(stage)
	const spec = getProgramSpec(program)
	const expansionSegment = spec?.acceptUnknown
		? { ...segment, expansion: { ...segment.expansion, param: false } }
		: segment
	if (hasArgumentRules(program) && hasUnsafeExpansion(expansionSegment)) return false
	if (
		(Object.hasOwn(RESTRICTED_PROGRAMS, program) || Object.hasOwn(READ_ONLY_SUBCOMMANDS, program)) &&
		words.some((word) => word.unknown)
	) {
		return false
	}

	// Version/help queries are read-only for known programs (see
	// isVersionQuery): exact names only, `-v` only where it means version.
	if (args.length > 0 && isVersionQuery(program, args)) return true

	// Restricted programs are checked before the subcommand map: their
	// handlers encode per-subcommand rules the map cannot express (git falls
	// back to the map itself after its global-flag normalization). Lookups
	// use Object.hasOwn so prototype keys (`toString`, `constructor`) never
	// match a table.
	const restrictedCheck = Object.hasOwn(RESTRICTED_PROGRAMS, program) ? RESTRICTED_PROGRAMS[program] : undefined
	if (restrictedCheck) return restrictedCheck(args)

	if (spec) return evaluateWords(spec, words)

	const allowedSubs = Object.hasOwn(READ_ONLY_SUBCOMMANDS, program) ? READ_ONLY_SUBCOMMANDS[program] : undefined
	if (allowedSubs) {
		const sub = args[0]
		if (sub === undefined) return false

		// Legacy Set<string>: any sub-sub-command allowed once the parent
		// subcommand is in the set. Restricted handlers returned above may consult
		// these Sets internally through subcommandSetAllows(); they do not fall back
		// to this branch.
		if (allowedSubs instanceof Set) {
			return allowedSubs.has(sub)
		}

		// Fine-grained: per-sub-sub-command allowlist. Absent sub-sub-command
		// (e.g. `gh pr` with no third token) is blocked — `gh pr` alone is
		// useless and treating it as read-only invites confusion.
		const allowedActions = Object.hasOwn(allowedSubs, sub) ? allowedSubs[sub] : undefined
		if (allowedActions === undefined) return false
		if (allowedActions === "*") return true

		const action = args[1]
		return action !== undefined && allowedActions.includes(action)
	}

	return false
}

// Is this `rm ...` segment doing recursive+forceful deletion of a system path?
function isDangerousRmSegment(tokens: string[]): boolean {
	let recursive = false
	let force = false
	const paths: string[] = []
	for (const tok of tokens.slice(1)) {
		if (tok === "--recursive") recursive = true
		else if (tok === "--force") force = true
		else if (tok.startsWith("-") && !tok.startsWith("--")) {
			for (const ch of tok.slice(1)) {
				if (ch === "r" || ch === "R") recursive = true
				else if (ch === "f") force = true
			}
		} else if (!tok.startsWith("-")) {
			paths.push(tok)
		}
	}
	if (!recursive && !force) return false
	return paths.some((p) => DANGEROUS_RM_PATHS.test(p))
}

interface SegmentExpansion {
	param: boolean
	brace: boolean
	globs: string[]
}

const OUTPUT_REDIRECT_OPERATORS = new Set([">", ">>", ">|", ">&", "&>", "&>>"])

/** The single operator set shared by parsing and every output-write security gate. */
export function isOutputRedirectOperator(op: string): boolean {
	return OUTPUT_REDIRECT_OPERATORS.has(op)
}

/** Redirect destinations must be literal before a caller resolves their filesystem path. */
export function isStaticRedirectWord(word: Word): boolean {
	return !word.unknown && !word.globs && !word.brace && !word.procSubst && word.nested.length === 0
}

/** Exact process/device sinks that do not capture output in another filesystem file. */
export function isDeviceSinkRedirectTarget(target: string): boolean {
	return ["/dev/null", "/dev/stdout", "/dev/stderr"].includes(target) || /^\/dev\/fd\/\d+$/.test(target)
}

export interface Segment {
	tokens: string[]
	/** Redirect operations retain the parsed target so security-sensitive callers
	 * can distinguish literal text from expansion and substitution syntax. */
	ops: Array<{ op: string; target?: string; targetWord?: Word }>
	/** Leading `KEY=value` assignments — stripped from tokens, applied at execution. */
	env: string[]
	expansion: SegmentExpansion
}

function emptySegment(): Segment {
	return { tokens: [], ops: [], env: [], expansion: { param: false, brace: false, globs: [] } }
}

function poisonSegment(): Segment {
	return { ...emptySegment(), ops: [{ op: "(" }] }
}

// The previous tokenizer removed unquoted parameter expansions from argv.
// Keep that normalization for remembered and denied command forms.
function legacyWordText(word: Word): string {
	if (!word.unknown) return word.text
	let text = ""
	for (let i = 0; i < word.text.length; i++) {
		const char = word.text[i]
		if (char !== "$" || word.text[i + 1] === "(") {
			text += char
			continue
		}
		const next = word.text[i + 1]
		if (next === "{") {
			let depth = 1
			i += 2
			while (i < word.text.length && depth > 0) {
				if (word.text[i] === "{") depth++
				else if (word.text[i] === "}") depth--
				i++
			}
			i--
			continue
		}
		if (next !== undefined && /[A-Za-z_0-9@*#?$!-]/.test(next)) {
			i++
			if (/[A-Za-z_]/.test(next)) while (i + 1 < word.text.length && /\w/.test(word.text[i + 1])) i++
			continue
		}
		text += char
	}
	return text
}

function assignmentText(assignment: { name: string; value: Word }): string {
	return `${assignment.name}=${assignment.value.text}`
}

function addWord(segment: Segment, word: Word): void {
	const text = legacyWordText(word)
	const tokens = word.quoted ? [text] : text.split(/[\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/)
	if (text.length === 0) segment.tokens.push("")
	else for (const token of tokens) if (token.length > 0) segment.tokens.push(token)
	segment.expansion.param ||= word.unknown
	segment.expansion.brace ||= word.brace
	if (word.globs) segment.expansion.globs.push(text)
	if (word.procSubst) segment.ops.push({ op: "<(" })
}

type CommandStage = Extract<Stage, { kind: "command" }>
type ComplexStage = Extract<Stage, { kind: "complex" }>

function addRedirect(segment: Segment, redirect: Redirect): void {
	const target = redirect.target
	segment.ops.push(target ? { op: redirect.op, target: target.text, targetWord: target } : { op: redirect.op })
	if (redirect.fd) segment.tokens.push(redirect.fd)
	if (redirect.heredocStart) {
		segment.tokens.push(redirect.heredocStart)
		if (redirect.target) segment.tokens.push(...redirect.target.text.split(/\s+/).filter(Boolean))
		if (redirect.heredocEnd) segment.tokens.push(redirect.heredocEnd)
		return
	}
	// Output redirect targets were consumed by the old tokenizer. Other
	// targets stayed in argv order and are restored by source offset sorting.
	if (redirect.target && !isOutputRedirectOperator(redirect.op)) {
		const text = legacyWordText(redirect.target)
		if (text.length > 0 || redirect.target.quoted) segment.tokens.push(text)
	}
}

function commandStageSegment(stage: CommandStage): Segment {
	const segment = emptySegment()
	segment.env = stage.env.map(assignmentText)
	const events = [
		...stage.words.map((word) => ({ start: word.start ?? -1, word })),
		...stage.redirects.map((redirect) => ({ start: redirect.start ?? -1, redirect })),
	].sort((a, b) => a.start - b.start)
	for (const event of events) {
		if ("word" in event) addWord(segment, event.word)
		else addRedirect(segment, event.redirect)
	}
	return segment
}

function* wordsNestedCommands(words: Word[]): Generator<CommandStage> {
	for (const word of words) {
		for (const nested of word.nested) yield* allCommands(nested)
	}
}

/** Env values, argv words and redirect targets of one stage. */
function stageWords(stage: Stage): Word[] {
	const targets = stage.redirects.flatMap((redirect) => (redirect.target ? [redirect.target] : []))
	return stage.kind === "command"
		? [...stage.env.map((assignment) => assignment.value), ...stage.words, ...targets]
		: targets
}

function* allCommands(parsed: ParsedBash): Generator<CommandStage> {
	for (const assignment of parsed.assignments) yield* wordsNestedCommands([assignment.value])
	for (const statement of parsed.statements) {
		for (const stage of statement.stages) {
			if (stage.kind === "complex") {
				const testStage = stage.node === "test_command" ? singleBracketTestStage(stage) : null
				if (testStage) yield testStage
				yield* allCommands(stage.inner)
				yield* wordsNestedCommands(stageWords(stage))
				continue
			}
			yield stage
			yield* wordsNestedCommands(stageWords(stage))
		}
	}
}

function hasUnknownOrNested(parsed: ParsedBash): boolean {
	const unknownWord = (word: Word): boolean => word.unknown || word.nested.length > 0
	for (const assignment of parsed.assignments) if (unknownWord(assignment.value)) return true
	for (const statement of parsed.statements) {
		for (const stage of statement.stages) {
			if (stage.kind === "complex") {
				const testStage = stage.node === "test_command" ? singleBracketTestStage(stage) : null
				if (
					testStage &&
					(testStage.env.some((assignment) => unknownWord(assignment.value)) || testStage.words.some(unknownWord))
				) {
					return true
				}
				if (hasUnknownOrNested(stage.inner)) return true
			}
			if (stageWords(stage).some(unknownWord)) return true
		}
	}
	return false
}

function singleBracketTestStage(stage: ComplexStage): CommandStage | null {
	const source = stage.source.trim()
	if (!source.startsWith("[") || source.startsWith("[[") || !source.endsWith("]")) return null
	const parsed = parseBash(`test${source.slice(1, -1)}`)
	if (parsed?.statements.length !== 1 || parsed.assignments.length > 0) return null
	const testStage = parsed.statements[0].stages[0]
	if (parsed.statements[0].stages.length !== 1 || testStage?.kind !== "command") return null
	const program = testStage.words[0]
	if (program?.text !== "test") return null
	const closing: Word = { ...emptyWord(), text: "]", start: Number.MAX_SAFE_INTEGER }
	return {
		...testStage,
		words: [{ ...program, text: "[" }, ...testStage.words.slice(1), closing],
		redirects: [...testStage.redirects, ...stage.redirects],
	}
}

function singleBracketTestSegments(stage: ComplexStage): Segment[] {
	const testStage = singleBracketTestStage(stage)
	return testStage ? [commandStageSegment(testStage)] : [poisonSegment()]
}

function toSegments(parsed: ParsedBash): Segment[] {
	const segments: Segment[] = []
	for (const statement of parsed.statements) {
		for (const stage of statement.stages) {
			if (stage.kind === "command") segments.push(commandStageSegment(stage))
			else if (stage.node === "test_command" && statement.stages.length === 1)
				segments.push(...singleBracketTestSegments(stage))
			else {
				const poison = poisonSegment()
				for (const redirect of stage.redirects) addRedirect(poison, redirect)
				segments.push(poison)
			}
		}
		if (statement.next === "&") segments.at(-1)?.ops.push({ op: "&" })
	}
	return segments
}

// Parse top-level pipeline stages into the compatibility shape used by rules,
// remembered scopes, the bash tool guard and artifact detection.
export function parseCommandSegments(command: string): Segment[] {
	return parseCommand(command).segments
}

interface ParsedCommand {
	segments: Segment[]
	model: ParsedBash | null
}

/** Kimchi refuses backticks, so they count as a failed parse here. */
function parseCommand(command: string): ParsedCommand {
	const model = command.includes("`") ? null : parseBash(command)
	return { segments: model ? toSegments(model) : [poisonSegment()], model }
}

/** For text without a parse: true when it may run a nested command. */
function hasUnparsedSubstitution(command: string): boolean {
	return command.includes("`") || command.includes("$(")
}

function firstSegmentTokens(command: string): string[] {
	return parseCommandSegments(command)[0]?.tokens ?? []
}
