# Read-only bash programs

`isReadOnlyBashCommand()` in `src/extensions/permissions/taxonomy.ts` decides which bash commands can run without a permission prompt. Default and auto modes accept these commands with the `readonly` decision source. Plan mode uses the same check to allow reads and reject writes. A command that fails the check is not banned: it follows the normal approval flow for the current mode.

## Registry and tool specs

Per-program rules live in `src/extensions/permissions/read-only-programs/`. The shared parser and evaluator are in `args.ts`, and `types.ts` defines `ToolSpec`. `registry.ts` maps exact program names to specs and collects their unsafe environment variables.

Programs with no dangerous argument forms live in `plain.ts`. Programs with write, execution, operand, or other special rules have their own files. Git remains in `taxonomy.ts` because it has a separate subcommand-aware classifier.

`htop` is not a read-only program, so it prompts. It writes `htoprc` even with `--readonly`, and it reads piped stdin as keystrokes, which can kill processes. `top` stays read-only: without a TTY it has no write or kill path.

Specs use exact program names, not paths. For example, the `fd` spec also names `fdfind`, and the `bat` spec also names `batcat`.

## Union rule

Each spec covers the union of the GNU, BSD, Rust, and Go implementations that Kimchi may encounter. Do not use the host OS or installed version to choose rules. Homebrew, containers, and remote sandboxes can put a different implementation on `PATH`.

When implementations parse an argument differently, use the more dangerous reading. If the parser cannot establish that a form is safe, return `false`. An unnecessary prompt is acceptable; silently allowing a write or execution is not.

Long-option deny rules accept prefixes. This matches `getopt_long` and Git's parser. It also deliberately rejects abbreviations on tools whose parsers require full names.

## Value-taking arguments

`valueShort` lists short options that take values. `attachedValueShort` covers optional values that must be attached, such as `date -Iseconds`. `valueLong` lists long options that take values.

A value entry hides the rest of its token, and sometimes the next token, from flag checks. A wrong entry can therefore hide a dangerous option. Add a `valueShort` or `valueLong` entry only after auditing every covered implementation. Each entry must either:

- take a value and end the short-option bundle there, or
- be rejected as an unknown option before the program does anything.

The second case permits platform-specific entries such as GNU `date -d` and BSD `date -v`.

Some tools do not follow getopt bundle rules. Old `tree` versions keep scanning after a value-taking letter: `tree -Lo 1 out` sets the depth to `1` and writes to `out`. For this reason, `tree` has no value entries. Every letter in its short bundles is checked, including letters inside attached values.

For a bare long option, an exact `valueLong` match wins over prefix matching. Otherwise, a typed prefix can match a value-taking name. For example, `--foob value` can consume `value` when `valueLong` contains `foobar`.

`noValueLong` provides the exact-match exception for audited long options that do not take a separate value. It applies only to the exact typed name on a bare `--name` token. It does not apply to prefixes or override the value already present in `--name=value`.

The no-value reading wins if the same exact name appears in both `noValueLong` and `valueLong`. The parser leaves the next token to be processed normally instead of consuming it. This conservative overlap rule prevents a later dangerous flag from being hidden as a value. It can add a prompt when the next token becomes an extra operand.

Deny rules also apply after `--`. An undeclared value option can take `--` as its value, so a denied flag after it would otherwise be hidden. As a result, `rg -- --pre file` prompts. Operand counting and `check` still treat everything after `--` as operands.

## Shell expansion

Permission checks parse commands with the tree-sitter bash grammar. Parse failures and unsupported syntax fail closed. A command that does not parse is never read-only, so it prompts.

Kimchi refuses some syntax that bash runs. Examples are `$((…))`, `$[…]`, `!`, `>(…)`, nesting deeper than four levels, a parse tree deeper than 256 levels, and commands over 64 KiB. Long `&&` and `||` chains do not count toward the tree depth. So a failed parse must not hide commands from deny rules and hard blocks. On a failed parse, both checks split the raw text on `|`, `&`, `;`, newlines, `$(`, backticks, `<(`, `>(` and parentheses or braces. They drop quotes, leading `KEY=value` words and keywords such as `if`, `then` and `!`, and check each fragment as a command. This over-matches on purpose. For example, `echo $((1)) | rm x` matches a `rm:*` deny rule, and `true $((1)); rm -rf /` is hard-blocked. A deny rule can then block a command that only mentions the denied program as text.

The grammar leaves some substitutions as plain text, although bash runs them: backticks and `<(…)`/`>(…)` inside a `${X:-…}` operator word, and backticks inside an unquoted heredoc body. The checker refuses these words, so the parse fails and the fallback above applies. A heredoc with a quoted delimiter (`<<'EOF'`, `<<"EOF"`, `<<\EOF`) is literal text, and its body is not checked for commands.

ANSI-C strings (`$'…'`) are decoded the way bash 4.2+ decodes them, including `\xHH`, `\nnn`, `\uHHHH`, `\UHHHHHHHH` and `\cX`, so `$'\x72m' -rf /` is hard-blocked as `rm`. A NUL ends the string. A `\u` or `\U` escape, a byte above 0x7f and a control character make the word an unknown value, because bash 3.2 and the locale can change them. The raw-text fallback decodes these strings too.

This grammar release ends a word at a backslash escape right after a quote: it reads `'r'\m` as `'r'` and `\m`, but bash runs `rm`. The same split moves an assignment value into the command name in `x='a'\b ls`, and cuts the redirect target in `> '/dev/null'\x`. When two words touch outside one word, the parse fails and the fallback above applies. The common `'it'\''s'` idiom parses as one word.

Bash can change argument tokens before a program runs. Segments for Git, kubectl and registry tools with argument rules are rejected when they contain:

- parameter expansion, quoted or unquoted, except inside single quotes;
- unquoted brace expansion such as `{a,b}` or `{a..c}`;
- an unquoted glob that starts with `*`, `?`, `[`, or `-`. A bracket form such as `[ab]` counts as a glob even without `*` or `?`;
- any unquoted glob when the spec has `maxOperands`, because expansion can add operands.

Path-leading globs such as `rg foo src/*.ts` and `rg foo ./*.ts` remain allowed for deny-only tools because every expanded name retains that literal path prefix. A literal prefix elsewhere in a pattern does not make it safe. Globs starting with `*`, `?`, or `[` can expand to dash-leading options, and globs starting with `-` can produce options directly, so all are rejected. Quoted patterns such as `rg 'a{2,3}' f` remain allowed. A literal `$` is not an expansion, so `rg "foo$" f` and `rg foo$ f` remain allowed.

Every check reads a locale quote `$"…"` as a plain double quote. So `sort $"-o" x f` is checked as `sort -o x f` and prompts, and `$"rm" -rf /` is hard-blocked. Bash translates `$"…"` only when `TEXTDOMAIN` points to a message catalog. The checker does not model that case.

This keeps kubectl `--kubeconfig` safe: `kubectl get pods {--kubeconfig=x,-A}`, `K=--kubeconfig=x; kubectl get pods $K`, `kubectl get pods *` and `kubectl get pods --kubeconf[i]g=x` all prompt, including inside a compound command.

One exception: a `[`-leading glob is allowed on `git check-mailmap`, because all its options are read-only. Every other expansion form is still rejected there.

`test` and `[` refuse any `-v` argument. Bash 4.2+ expands an array subscript in the variable name, and that runs `$(…)` even inside single quotes. `test` does not parse options with getopt, so the check looks at every token. The integer operators `-eq`, `-ne`, `-lt`, `-le`, `-gt`, and `-ge` are read-only only between plain decimal numbers, such as `[ 1 -lt 2 ]`. Bash's `test` builtin rejects other operands, but `[[` and other shells evaluate them as arithmetic, where an array subscript runs `$(…)`. So `test "$n" -gt 0` and `[ $# -eq 0 ]` prompt.

Command substitution `$(…)`, backticks, and input process substitution `<(…)` are allowed when every nested command is independently read-only and the outer program accepts a run-time argument value. Plain programs accept these values, so `cat "$(pwd)/f"` and `echo "$(date)"` do not prompt. Programs with argument rules refuse them unless their spec has a specific rule for unknown values. For example, `test` accepts at most one quoted unknown value, and only when no other known argument contains `[` and no argument can expand by glob or brace. The unknown value itself may contain `[`, as in `test "$X[foo]" = y`. This prevents an unknown `-v` from being paired with an array subscript. Output process substitution `>(…)` remains refused. Deny and hard-block checks also inspect nested commands.

Programs without argument rules keep their existing expansion behavior, so `cat *.log`, `cat -*`, and `cat $HOME/f` do not start prompting.

npm and pnpm intentionally reject every parameter expansion in their arguments, including read-only commands such as `npm view "$PKG"` and `pnpm view "$PKG"`. Expanded values can carry command substitution as well as harmless parameter values, so there is no segment-aware exception for `view` or other read-only subcommands.

## Adding a tool

1. Audit the tool's supported implementations and document the result in the spec's required `audit` field.
2. Create `<tool>.ts` in `read-only-programs/`. Export a `ToolSpec` with every dangerous short and long option, value rule, operand limit, environment rule, and special check.
3. Create the sibling `<tool>.test.ts`. Test the public `isReadOnlyBashCommand()` path, including exact, attached, bundled, abbreviated, and operand-order forms where applicable.
4. Add the module to `TOOL_MODULES` in `registry.ts`. Use `plain.ts` instead when the audit finds no argument rules.
5. Run `pnpm exec vitest run src/extensions/permissions`. If the set of names changed, update the registry name snapshot with Vitest's `-u` option and review the new list.
6. Run `pnpm run check` before committing.

A registry guard requires a sibling test for every spec with rules. It also checks audit text, duplicate names, overlap with other classifiers, and invalid value/deny combinations.

## Known false positives

These safe forms deliberately prompt. Do not weaken a deny rule to remove the prompt without a new cross-implementation audit.

- `fd -ex`: `x` is an attached extension value, but the parser also sees the denied execute letter `x` because `fd` has no value entries.
- `uniq -w N f`: GNU `-w` takes a value, but it is not a shared value rule. `N` is counted as an operand, so the command exceeds `maxOperands: 1`.
- Abbreviated long options on tools without prefix support: for example, `rg --pr=x p` prompts even though ripgrep requires the full option name. Shared prefix matching follows the more permissive parsers.
- `tree -R` alone: the rule rejects `-R` because combining it with `-H` can write HTML files, without requiring `-H` to be present.
- `tree -Iout`: the attached ignore pattern contains `o`, which is also the output option letter. Since `tree` has no value entries, every bundle letter is checked.
- `git grep -eOops b`: the attached pattern contains `O`, while Git checks conservatively reject `O` anywhere in a short-option token. Use `git grep -e Oops b` instead.
- `test -v X`: a plain variable name is safe, but telling it from a subscript after quote removal is not worth the risk.
- `npm audit fix --dry-run`: it writes nothing, but the rule refuses every `audit fix` to stay simple.
- `npm view "$PKG"` and `pnpm view "$PKG"`: npm/pnpm reject all argument expansions, even for read-only subcommands, because an expanded value can also carry command substitution.
- `test` and `[` accept at most one quoted unknown value when no other known argument contains `[`, so `[ "$X" = y ]` and `test -d "$HOME/.config"` are read-only. Unquoted expansions, multiple unknown values, and combinations with `[`-bearing arguments still prompt because an expanded word could become `-v` or supply an array subscript. A glob or brace form next to an unknown value also prompts, for example `test "$X" x*`. The glob can match a file named `x[$(cmd)]`, and that name then becomes the subscript.
- `bat f cache`: a file operand named `cache` is treated as the cache subcommand. Use `bat f ./cache` to display that file without a prompt.

## Known limits

- `git -C <dir>` and `cd <dir> && git ...` both read that directory's git config. A one-time probe with real git (bare layout with `core.worktree = ..` and `core.fsmonitor = touch marker; false`) ran the fsmonitor command on `git -C <dir> status`, and the marker file appeared. `-C` stays allowed. A directory with a planted config can still run a command.
- `--git-dir` is allowed only when its value ends in a `.git` path component, because git never tracks a path named `.git`. `--work-tree` is allowed, because git reads config from the git dir, not the work tree.
- kubectl `--kubeconfig` is refused as a literal flag. Any expansion in a kubectl segment (parameter, brace, or a leading or bracket glob) is refused too, because it could build that flag. kubectl `config` allows only `view`, `get-contexts`, `get-clusters`, `get-users` and `current-context`, and bare `kubectl config` prompts. `kubectl config view --raw` is allowed: it prints credentials but writes nothing. npm and pnpm refuse `audit fix` and `audit --fix`. Other subcommand-table programs such as `gh` have no flag checks and are not covered.
- `kubectl cluster-info dump --output-directory=DIR` and the global `--cache-dir=DIR` flag can write files and are still allowed.
- `--output` (and its abbreviations) is refused on every git subcommand, not only diff and log.
- A command with CRLF line endings always prompts, because an unquoted `\r` is not a word break in bash.
- Wrappers such as `time`, `env` and `nice` are not unwrapped for hard blocks and deny rules. This is the same as before the bash model existed.

These shapes fail closed today. They prompt even when they look safe, and are follow-ups:

- A pipeline with a redirect on a non-final stage, or after `&&`: `cd x && pnpm test 2>&1 | tail`.
- `! cmd`.
- `export A=1`.
- Several assignments with no command: `x=1 y=2`.
- Arithmetic expansion: `$((1 + 2))`.

## Shell syntax

A newline splits commands like `;`. A `#` inside a word is text, not a comment, so `echo x#; rm -rf src` still checks `rm`. Heredoc bodies are not split into commands. A `KEY=value;` segment with no command is still checked against the unsafe env list.

The bash model must hold every word that bash runs. That includes words after a redirect (`rm >/dev/null -rf /etc` runs `rm -rf /etc`) and the commands after a heredoc marker (`cat <<EOF && rm -rf /etc`). The read-only check must not see a word that the program does not get. A redirect target is not an argument, so `git <log push --force` runs `git push --force` and prompts. A shape the parser cannot model fails closed: the command prompts, and hard blocks and deny rules still apply through the raw-text fallback. Examples are `time ( ... )`, an unquoted `\r`, and a `$` at the end of a line.

In a compound command, read-only parts are auto-allowed only when the whole command has no hidden effects: unsafe env assignments (including a bare `KEY=value;` part) or expansions for programs with rules. Otherwise those parts prompt like any other part. Parts allowed by a rule stay allowed.

## Parser loading

The bash parser is a WASM module. Startup starts loading it and does not wait for it. The first agent run and the first `!` command wait until it is ready. A parse before the parser is ready is treated as unparseable, so it fails closed: no auto-allow, and hard blocks and deny rules over-match.

If loading fails, startup still works. Each agent run stops with an error notice, and each `!` command fails with exit code 1. Both show the same message, which names the file and asks the user to reinstall kimchi. In print mode the message goes to stderr.

`kimchi version --self-check` loads the parser and parses a simple command. It exits with code 1 and prints the same message if that fails. The updater runs it on a downloaded binary before it replaces the installed one, and the release and canary workflows run it on every built binary. Older releases ignore the flag, so a downgrade still installs.
