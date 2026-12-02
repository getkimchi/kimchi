import type { ToolSpec } from "./types.js"

// Programs safe to invoke with any arguments: they read files or system state
// but cannot execute other programs, write files (beyond stdout), or mutate
// system state. New entries need an audit for execution and file-write flags.
export const plainSpecs: ToolSpec[] = [
	{ names: ["cat", "head", "tail"], audit: "Read files and write their contents only to stdout." },
	{ names: ["ls"], audit: "Lists directory entries and metadata without modifying them." },
	{
		names: ["pwd", "cd", "pushd", "popd"],
		audit: "Inspect or change only the shell process working directory and directory stack.",
	},
	{ names: ["echo"], audit: "Writes its arguments only to stdout." },
	{ names: ["wc"], audit: "Counts input bytes, characters, words, or lines and writes only to stdout." },
	{ names: ["stat", "du", "df"], audit: "Read file, directory, or filesystem metadata without modifying it." },
	{ names: ["which", "whereis", "type"], audit: "Locate commands and report their names or paths only." },
	{ names: ["printenv", "uname", "whoami", "who", "id"], audit: "Read environment, system, or identity state." },
	{ names: ["cal", "uptime", "ps"], audit: "Display calendar, uptime, or process information only." },
	{
		names: ["top"],
		audit:
			"No flag writes a file or runs a command. procps top exits without a TTY unless -b is given, and batch mode reads no input, so its rcfile write, kill, renice, and inspect commands are interactive only. macOS top cannot send signals in logging mode. procps may create empty config directories at startup, which is accepted because it writes no files.",
	},
	{ names: ["free"], audit: "Reads memory usage and writes the summary only to stdout." },
	{ names: ["grep", "egrep", "fgrep"], audit: "Search input and write matching text only to stdout." },
	{ names: ["jq"], audit: "Filters JSON input and writes the result only to stdout." },
	{ names: ["eza", "column"], audit: "Format directory entries or tabular input only for stdout." },
	{ names: ["basename", "dirname", "realpath", "readlink"], audit: "Read or format path names without changing them." },
	{ names: ["tty"], audit: "Reports the controlling terminal name only." },
	{ names: ["tr", "cut"], audit: "Filter input text and write only to stdout." },
	{
		names: ["true", "false", "sleep"],
		audit: "Return status or delay without file writes.",
	},
	{
		names: ["md5", "md5sum", "sha1sum", "sha224sum", "sha256sum", "sha384sum", "sha512sum", "shasum", "cksum", "b3sum"],
		audit: "Hash input and write checksums only to stdout.",
	},
	{ names: ["comm", "cmp", "tac", "nl", "od", "hexdump"], audit: "Compare or format input only for stdout." },
	{ names: ["strings"], audit: "Extracts printable strings; -o prints offsets rather than naming an output file." },
	// Windows counterpart of grep (no grep.exe on stock Windows).
	{ names: ["findstr"], audit: "Searches Windows input text and writes matches only to stdout." },
]
