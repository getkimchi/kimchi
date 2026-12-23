import { CLI_OPTIONS } from "../cli-args.js"
import { COMMANDS } from "./registry.js"

/**
 * `kimchi completion <bash|zsh|fish>` — print a shell completion script.
 *
 * The script is generated from the same sources the CLI itself renders:
 * subcommand names come from the COMMANDS registry, flag names from
 * CLI_OPTIONS. Adding a subcommand or a flag therefore updates the
 * completions with no second list to keep in sync.
 *
 * The shape mirrors `kimchictl completion` (getkimchi/kimchictl): print to
 * stdout, one shell per invocation, and a usage error (exit 2) for an
 * unsupported or missing shell.
 */

/** Shells we can emit a completion script for. */
const SHELLS = ["bash", "zsh", "fish"] as const

/**
 * Top-level command names offered as completions. Hidden commands stay
 * dispatchable but are not advertised — same rule the help screen uses.
 */
function commandNames(): string[] {
	return COMMANDS.filter((c) => !c.hidden).map((c) => c.name)
}

/**
 * Harness flags offered as completions. These apply to the harness (no
 * subcommand), but completing them alongside subcommand names is what users
 * expect — `kimchi --mod<TAB>` should suggest `--model`.
 *
 * Hidden options are skipped: they are internal plumbing (review internals,
 * debug prompts), not something to advertise at a prompt.
 */
function flagNames(): string[] {
	return Object.entries(CLI_OPTIONS)
		.filter(([, def]) => def.hidden !== true)
		.map(([name]) => `--${name}`)
}

/** Shell names to complete after `kimchi completion `. */
const SHELL_NAMES = [...SHELLS]

function bashScript(): string {
	const all = [...commandNames(), ...flagNames()].join(" ")
	const flags = flagNames().join(" ")
	return `# kimchi bash completion — source this file or place it in /etc/bash_completion.d/
_kimchi() {
  local cur
  cur="\${COMP_WORDS[COMP_CWORD]}"
  if [ "$COMP_CWORD" -eq 1 ]; then
    COMPREPLY=( $(compgen -W "${all}" -- "$cur") )
    return 0
  fi
  case "\${COMP_WORDS[1]}" in
    completion)
      [ "$COMP_CWORD" -eq 2 ] && COMPREPLY=( $(compgen -W "${SHELL_NAMES.join(" ")}" -- "$cur") ) ;;
    *)
      [ "$COMP_CWORD" -eq 2 ] && COMPREPLY=( $(compgen -W "${flags}" -- "$cur") ) ;;
  esac
  return 0
}
complete -F _kimchi kimchi`
}

function zshScript(): string {
	const commands = commandNames()
		.map((c) => `"${c}"`)
		.join(" ")
	const flags = flagNames()
		.map((f) => `"${f}"`)
		.join(" ")
	return `#compdef kimchi
# kimchi zsh completion — place in a directory on $fpath as _kimchi
_kimchi() {
  local -a commands=(${commands})
  local -a flags=(${flags})
  if (( CURRENT == 2 )); then
    _arguments "1:argument:(\${commands} \${flags})"
    return
  fi
  case "$words[2]" in
    completion)
      (( CURRENT == 3 )) && _arguments "2:shell:(${SHELL_NAMES.join(" ")})" ;;
    *)
      (( CURRENT == 3 )) && _arguments "2:flag:(\${flags})" ;;
  esac
}
_kimchi "$@"`
}

function fishScript(): string {
	const commands = commandNames().join(" ")
	const flags = flagNames().join(" ")
	return `# kimchi fish completion — place in ~/.config/fish/completions/kimchi.fish
complete -c kimchi -f
complete -c kimchi -n '__fish_use_subcommand' -a '${commands}'
complete -c kimchi -n '__fish_seen_subcommand_from completion' -a '${SHELL_NAMES.join(" ")}'
complete -c kimchi -n 'not __fish_use_subcommand' -a '${flags}'`
}

/**
 * `kimchi completion [bash|zsh|fish]` — print the completion script for the
 * requested shell on stdout.
 *
 * With no shell argument, or an unsupported one, print the usage line on
 * stderr and return 2 (incorrect invocation) rather than falling through to
 * the harness — a bare `kimchi completion` must never start an agent session.
 */
export async function runCompletion(args: string[]): Promise<number> {
	if (args.includes("--help") || args.includes("-h")) {
		printUsage()
		return 0
	}

	const positional = args.find((a) => !a.startsWith("-"))

	if (positional === undefined) {
		console.error("kimchi completion: missing shell — one of: bash, zsh, fish")
		printUsage()
		return 2
	}

	switch (positional) {
		case "bash":
			console.log(bashScript())
			return 0
		case "zsh":
			console.log(zshScript())
			return 0
		case "fish":
			console.log(fishScript())
			return 0
		default:
			console.error(`kimchi completion: unsupported shell '${positional}' — one of: bash, zsh, fish`)
			printUsage()
			return 2
	}
}

function printUsage(): void {
	console.error("Usage: kimchi completion <bash|zsh|fish>")
	console.error("       kimchi completion bash > /etc/bash_completion.d/kimchi")
	console.error('       kimchi completion zsh  > "$fpath/_kimchi"')
	console.error("       kimchi completion fish > ~/.config/fish/completions/kimchi.fish")
}
