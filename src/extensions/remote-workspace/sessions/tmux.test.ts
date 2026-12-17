import { describe, expect, it } from "vitest"
import { PERMISSION_MODES } from "../../permissions/constants.js"
import { refOf } from "../../session-messages/index.js"
import {
	attachCommand,
	CSI_U_CONFIG_LINE,
	chatRefOf,
	createCommand,
	DETACH_HINT,
	existsCommand,
	featuresFlag,
	isUsableTmux,
	isValidSessionName,
	listCommand,
	MIN_TMUX,
	NOTICE_DISPLAY_MS,
	PASSTHROUGH_CONFIG_LINE,
	parseListOutput,
	parseTmuxVersion,
	plainAttachCommand,
	type StartSpec,
	stopCommand,
	TMUX_CONFIG_PATH,
	TMUX_SOCKET,
	tmuxConfigText,
	tmuxPrefix,
} from "./tmux.js"

const T = 'tmux -u -L kimchi -f "$HOME/.config/kimchi/tmux.conf"'

const SPEC: StartSpec = { name: "fix-login-1", cwd: "/home/sandbox/repo", resume: false, workspaceName: "QA Fix 1" }
const NO_FEATURES = { rgb: false, extkeys: false, clipboard: false }
const ALL_FEATURES = { rgb: true, extkeys: true, clipboard: true }

describe("constants", () => {
	it("match the remote contract", () => {
		expect(TMUX_SOCKET).toBe("kimchi")
		expect(TMUX_CONFIG_PATH).toBe("$HOME/.config/kimchi/tmux.conf")
		expect(MIN_TMUX).toEqual({ major: 3, minor: 2 })
		expect(NOTICE_DISPLAY_MS).toBe(4000)
		expect(DETACH_HINT).toBe("Ctrl+\\ leaves · kimchi keeps running")
		expect(tmuxPrefix()).toBe(T)
	})
})

describe("parseTmuxVersion", () => {
	it.each([
		["tmux 3.4", 3, 4],
		["tmux 3.3a", 3, 3],
		["tmux next-3.8", 3, 8],
		["3.5a", 3, 5],
		["tmux 10.12\n", 10, 12],
	])("parses %j", (text, major, minor) => {
		expect(parseTmuxVersion(text)).toEqual({ major, minor })
	})

	it.each(["garbage", "", "tmux", "tmux 3"])("returns undefined for %j", (text) => {
		expect(parseTmuxVersion(text)).toBeUndefined()
	})
})

describe("isUsableTmux", () => {
	it.each([
		[{ major: 3, minor: 1 }, false],
		[{ major: 3, minor: 2 }, true],
		[{ major: 3, minor: 5 }, true],
		[{ major: 4, minor: 0 }, true],
		[{ major: 2, minor: 9 }, false],
		[undefined, false],
	])("%j -> %s", (version, usable) => {
		expect(isUsableTmux(version)).toBe(usable)
	})
})

describe("isValidSessionName", () => {
	it.each(["a", "fix-login-1", "0", "a".repeat(64)])("accepts %j", (name) => {
		expect(isValidSessionName(name)).toBe(true)
	})

	it.each(["", "Abc", "a.b", "a:b", "a b", "a_b", "a".repeat(65)])("rejects %j", (name) => {
		expect(isValidSessionName(name)).toBe(false)
	})
})

describe("command strings", () => {
	it("list", () => {
		expect(listCommand().slice(0, listCommand().indexOf("|| true") + 7)).toBe(
			`command -v tmux >/dev/null 2>&1 || { echo "tmux=none"; exit 0; }; echo "tmux=$(tmux -V)"; ${T} list-sessions -F '#{session_name}\t#{session_created}\t#{session_activity}\t#{session_attached}\t#{pane_current_path}' 2>/dev/null || true`,
		)
	})

	it("list also reports which chat each session runs, and never fails for it", () => {
		expect(listCommand()).toContain(`|| true; ${T} list-panes -a -F '#{session_name}\t#{pane_pid}' 2>/dev/null | `)
		expect(listCommand()).toMatch(/; true$/)
	})

	it("list uses real tab characters, which tmux passes through", () => {
		expect(listCommand()).toContain("#{session_name}\t#{session_created}")
		expect(listCommand()).not.toContain("\\t")
	})

	it("create", () => {
		expect(createCommand(SPEC)).toBe(
			`${T} new-session -d -s 'fix-login-1' -c '/home/sandbox/repo' -x 200 -y 50 -e 'KIMCHI_WORKSPACE_NAME=QA Fix 1' -- bash -lc 'printf "Starting kimchi…\\r"; exec kimchi' \\; set-option -t '=fix-login-1:' @kimchi_workspace 'QA Fix 1'`,
		)
	})

	it("create with resume", () => {
		expect(createCommand({ ...SPEC, resume: true })).toContain(
			"-- bash -lc 'printf \"Starting kimchi…\\r\"; exec kimchi --resume' \\; set-option",
		)
	})

	it("create opens a saved chat by its file", () => {
		expect(createCommand({ ...SPEC, chatPath: "/home/sandbox/a b's;/x.jsonl" })).toContain(
			`-- bash -lc 'printf "Starting kimchi…\\r"; exec kimchi --session "$1"' kimchi '/home/sandbox/a b'\\''s;/x.jsonl' \\; set-option`,
		)
	})

	it("plain attach opens a saved chat by its file", () => {
		expect(plainAttachCommand({ ...SPEC, chatPath: "/home/sandbox/a b's;/x.jsonl" })).toBe(
			`cd '/home/sandbox/repo' && exec bash -lc 'printf "Starting kimchi…\\r"; exec kimchi --session "$1"' kimchi '/home/sandbox/a b'\\''s;/x.jsonl'`,
		)
	})

	describe.each([
		["plain", {}, "exec kimchi'"],
		["resume", { resume: true }, "exec kimchi --resume'"],
		["saved chat", { chatPath: "/home/sandbox/x.jsonl" }, `exec kimchi --session "$1"'`],
	])("the %s launch", (_label, extra, exec) => {
		const spec = { ...SPEC, ...extra }
		it.each([
			["create", () => createCommand(spec)],
			["plain attach", () => plainAttachCommand(spec)],
		])("in %s prints the start line with no newline, right before kimchi", (_where, build) => {
			const command = build()
			// The literal backslash-r goes to printf; a real newline would push kimchi's first frame down.
			expect(command).toContain(`bash -lc 'printf "Starting kimchi…\\r"; ${exec}`)
			expect(command).not.toContain('\\n"')
			expect(command).not.toContain("\n")
			expect(command.indexOf("Starting kimchi…")).toBeLessThan(command.indexOf("exec kimchi"))
			// printf reads the text as its format, so it must hold no format directive.
			const line = /printf "([^"]*)"/.exec(command)?.[1] ?? ""
			expect(line).toBe("Starting kimchi…\\r")
			expect(line).not.toContain("%")
		})
	})

	it("create keeps the tmux separator outside quotes", () => {
		expect(createCommand(SPEC)).toMatch(/' \\; set-option /)
	})

	it("create quotes a workspace name with spaces and a single quote", () => {
		const cmd = createCommand({ ...SPEC, workspaceName: "Bob's ws" })
		expect(cmd).toContain(`-e 'KIMCHI_WORKSPACE_NAME=Bob'\\''s ws'`)
		expect(cmd.endsWith(`@kimchi_workspace 'Bob'\\''s ws'`)).toBe(true)
	})

	// tmux reads a `;` at the end of an argument as the end of the command.
	it.each([
		["QA one;", "QA one\\;"],
		["QA one;;", "QA one;\\;"],
		["QA one\\;", "QA one\\\\;"],
		[";", "\\;"],
		["QA; one", "QA; one"],
		["QA one; ", "QA one; "],
	])("create escapes a final semicolon in the workspace name %j", (workspaceName, escaped) => {
		const cmd = createCommand({ ...SPEC, workspaceName })
		expect(cmd).toContain(`-e 'KIMCHI_WORKSPACE_NAME=${escaped}' --`)
		expect(cmd.endsWith(`@kimchi_workspace '${escaped}'`)).toBe(true)
	})

	it("create escapes a final semicolon in the folder", () => {
		expect(createCommand({ ...SPEC, cwd: "/home/sandbox/repo;" })).toContain("-c '/home/sandbox/repo\\;' -x")
	})

	// tmux reads `#` in the start folder as a format code and falls back to the home folder.
	it.each([
		["/home/sandbox/C#Demo", "/home/sandbox/C##Demo"],
		["/home/sandbox/a#{b}", "/home/sandbox/a##{b}"],
		["/home/sandbox/##", "/home/sandbox/####"],
		["/home/sandbox/x#;", "/home/sandbox/x##\\;"],
	])("create doubles # in the folder %s", (cwd, escaped) => {
		expect(createCommand({ ...SPEC, cwd })).toContain(`-c '${escaped}' -x`)
	})

	it("create doubles # only in the folder", () => {
		const cmd = createCommand({ ...SPEC, workspaceName: "QA #1", chatPath: "/x/C#Demo/c.jsonl" })
		expect(cmd).toContain("-e 'KIMCHI_WORKSPACE_NAME=QA #1'")
		expect(cmd).toContain("'/x/C#Demo/c.jsonl'")
		expect(cmd.endsWith("@kimchi_workspace 'QA #1'")).toBe(true)
	})

	it("plain attach keeps # as is, because the shell reads the folder", () => {
		expect(plainAttachCommand({ ...SPEC, cwd: "/home/sandbox/C#Demo" })).toContain("cd '/home/sandbox/C#Demo' ")
	})

	it("create quotes a cwd with spaces", () => {
		expect(createCommand({ ...SPEC, cwd: "/home/sandbox/my repo" })).toContain("-c '/home/sandbox/my repo'")
	})

	it("attach with every feature", () => {
		expect(attachCommand(SPEC, ALL_FEATURES)).toBe(
			`exec ${T} -T 'RGB,extkeys,clipboard' attach-session -t '=fix-login-1'`,
		)
	})

	it("attach without features omits -T", () => {
		expect(attachCommand(SPEC, NO_FEATURES)).toBe(`exec ${T} attach-session -t '=fix-login-1'`)
	})

	it("attach with some features keeps their order", () => {
		expect(attachCommand(SPEC, { rgb: true, extkeys: false, clipboard: true })).toBe(
			`exec ${T} -T 'RGB,clipboard' attach-session -t '=fix-login-1'`,
		)
	})

	it("attach is the same with resume, because the session already runs", () => {
		expect(attachCommand({ ...SPEC, resume: true }, NO_FEATURES)).toBe(attachCommand(SPEC, NO_FEATURES))
	})

	it("attach with a notice shows it after attach", () => {
		expect(attachCommand(SPEC, NO_FEATURES, "Could not clone acme/widgets.")).toBe(
			`exec ${T} attach-session -t '=fix-login-1' \\; display-message -d ${NOTICE_DISPLAY_MS} 'Could not clone acme/widgets.'`,
		)
	})

	it("attach with a notice keeps the features flag", () => {
		expect(attachCommand(SPEC, ALL_FEATURES, "Note.")).toBe(
			`exec ${T} -T 'RGB,extkeys,clipboard' attach-session -t '=fix-login-1' \\; display-message -d ${NOTICE_DISPLAY_MS} 'Note.'`,
		)
	})

	it("attach doubles # so tmux shows it and does not expand it", () => {
		expect(attachCommand(SPEC, NO_FEATURES, "fatal: issue #12 #{session_name}")).toContain(
			"'fatal: issue ##12 ##{session_name}'",
		)
	})

	it("attach doubles % so tmux shows it and does not read a time code", () => {
		expect(attachCommand(SPEC, NO_FEATURES, "disk 100% full, %H")).toContain("'disk 100%% full, %%H'")
	})

	it("attach quotes a notice with a single quote", () => {
		expect(attachCommand(SPEC, NO_FEATURES, "can't clone")).toContain(`'can'\\''t clone'`)
	})

	it("attach puts a multi-line notice on one line", () => {
		expect(attachCommand(SPEC, NO_FEATURES, "first\n  second\n")).toContain(`'first second'`)
	})

	it.each([
		["undefined", undefined],
		["empty", ""],
		["blank", "  \n "],
	])("attach with an %s notice adds no message", (_label, notice) => {
		expect(attachCommand(SPEC, NO_FEATURES, notice)).toBe(`exec ${T} attach-session -t '=fix-login-1'`)
	})

	it("exists", () => {
		expect(existsCommand("fix-login-1")).toBe(`${T} has-session -t '=fix-login-1'`)
	})

	it("stop", () => {
		expect(stopCommand("fix-login-1")).toBe(`${T} kill-session -t '=fix-login-1'`)
	})

	it("plain attach", () => {
		expect(plainAttachCommand(SPEC)).toBe(
			"cd '/home/sandbox/repo' && exec bash -lc 'printf \"Starting kimchi…\\r\"; exec kimchi'",
		)
	})

	it("plain attach with resume", () => {
		expect(plainAttachCommand({ ...SPEC, resume: true })).toBe(
			"cd '/home/sandbox/repo' && exec bash -lc 'printf \"Starting kimchi…\\r\"; exec kimchi --resume'",
		)
	})

	it("plain attach with a notice prints it before kimchi starts", () => {
		expect(plainAttachCommand(SPEC, "No tmux here.")).toBe(
			"printf '%s\\n\\n' 'No tmux here.'; cd '/home/sandbox/repo' && exec bash -lc 'printf \"Starting kimchi…\\r\"; exec kimchi'",
		)
	})

	it("plain attach quotes the notice and keeps # as is", () => {
		expect(plainAttachCommand(SPEC, "can't #1\nnext")).toBe(
			"printf '%s\\n\\n' 'can'\\''t #1 next'; cd '/home/sandbox/repo' && exec bash -lc 'printf \"Starting kimchi…\\r\"; exec kimchi'",
		)
	})

	it.each([
		["empty", ""],
		["blank", " \n"],
	])("plain attach with an %s notice prints nothing", (_label, notice) => {
		expect(plainAttachCommand(SPEC, notice)).toBe(
			"cd '/home/sandbox/repo' && exec bash -lc 'printf \"Starting kimchi…\\r\"; exec kimchi'",
		)
	})

	it("plain attach quotes a cwd with a single quote", () => {
		expect(plainAttachCommand({ ...SPEC, cwd: "/home/sandbox/it's" })).toBe(
			"cd '/home/sandbox/it'\\''s' && exec bash -lc 'printf \"Starting kimchi…\\r\"; exec kimchi'",
		)
	})

	describe.each(PERMISSION_MODES)("permission mode %s", (permissionMode) => {
		const spec = { ...SPEC, permissionMode }

		it("create sets it for kimchi, before the command", () => {
			expect(createCommand(spec)).toBe(
				createCommand(SPEC).replace(" -- bash", ` -e 'KIMCHI_PERMISSIONS=${permissionMode}' -- bash`),
			)
			expect(createCommand(spec)).toContain(
				`-e 'KIMCHI_WORKSPACE_NAME=QA Fix 1' -e 'KIMCHI_PERMISSIONS=${permissionMode}' -- bash -lc '`,
			)
		})

		it("plain attach exports it before kimchi starts", () => {
			expect(plainAttachCommand(spec)).toBe(
				`cd '/home/sandbox/repo' && export KIMCHI_PERMISSIONS='${permissionMode}' && exec bash -lc 'printf "Starting kimchi…\\r"; exec kimchi'`,
			)
		})

		it("plain attach exports it after the notice", () => {
			expect(plainAttachCommand(spec, "No tmux here.")).toBe(
				`printf '%s\\n\\n' 'No tmux here.'; cd '/home/sandbox/repo' && export KIMCHI_PERMISSIONS='${permissionMode}' && exec bash -lc 'printf "Starting kimchi…\\r"; exec kimchi'`,
			)
		})
	})

	it("create keeps the permission mode after a workspace name that ends with a semicolon", () => {
		expect(createCommand({ ...SPEC, workspaceName: "QA one;", permissionMode: "plan" })).toContain(
			"-e 'KIMCHI_WORKSPACE_NAME=QA one\\;' -e 'KIMCHI_PERMISSIONS=plan' -- bash",
		)
	})

	it("passes no permission mode when there is none", () => {
		const spec = { ...SPEC, permissionMode: undefined }
		expect(createCommand(spec)).not.toContain("KIMCHI_PERMISSIONS")
		expect(plainAttachCommand(spec)).not.toContain("KIMCHI_PERMISSIONS")
	})

	describe("start model", () => {
		const spec = { ...SPEC, model: "kimchi-dev/kimi-k2.6" }

		it("create sets it for kimchi, before the command", () => {
			expect(createCommand(spec)).toBe(
				createCommand(SPEC).replace(" -- bash", " -e 'KIMCHI_START_MODEL=kimchi-dev/kimi-k2.6' -- bash"),
			)
		})

		it("plain attach exports it before kimchi starts", () => {
			expect(plainAttachCommand(spec)).toBe(
				`cd '/home/sandbox/repo' && export KIMCHI_START_MODEL='kimchi-dev/kimi-k2.6' && exec bash -lc 'printf "Starting kimchi…\\r"; exec kimchi'`,
			)
		})

		it("create and plain attach set it next to the permission mode", () => {
			const both = { ...spec, permissionMode: "plan" as const }
			expect(createCommand(both)).toContain(
				"-e 'KIMCHI_PERMISSIONS=plan' -e 'KIMCHI_START_MODEL=kimchi-dev/kimi-k2.6' -- bash",
			)
			expect(plainAttachCommand(both)).toContain(
				"export KIMCHI_PERMISSIONS='plan' && export KIMCHI_START_MODEL='kimchi-dev/kimi-k2.6' && exec",
			)
		})

		it("quotes an id with a slash, a space, a single quote and #", () => {
			const odd = { ...SPEC, model: "custom/org/it's #1 model" }
			expect(createCommand(odd)).toContain("-e 'KIMCHI_START_MODEL=custom/org/it'\\''s #1 model' -- bash")
			expect(plainAttachCommand(odd)).toContain("export KIMCHI_START_MODEL='custom/org/it'\\''s #1 model' && exec")
		})

		it("escapes a final semicolon for tmux", () => {
			expect(createCommand({ ...SPEC, model: "p/m;" })).toContain("-e 'KIMCHI_START_MODEL=p/m\\;' -- bash")
		})

		it("passes no model when there is none", () => {
			expect(createCommand(SPEC)).not.toContain("KIMCHI_START_MODEL")
			expect(plainAttachCommand(SPEC)).not.toContain("KIMCHI_START_MODEL")
		})
	})

	describe.each(["Abc", "a.b", "a:b", "", "a".repeat(65), "x'; rm -rf ~; '"])("invalid name %j", (name) => {
		it("throws before any command is built", () => {
			const spec = { ...SPEC, name }
			const message = `Invalid session name: ${JSON.stringify(name)}`
			expect(() => createCommand(spec)).toThrow(message)
			expect(() => attachCommand(spec, ALL_FEATURES)).toThrow(message)
			expect(() => existsCommand(name)).toThrow(message)
			expect(() => stopCommand(name)).toThrow(message)
			expect(() => plainAttachCommand(spec)).toThrow(message)
		})
	})
})

describe("featuresFlag", () => {
	it("returns undefined when no feature is on", () => {
		expect(featuresFlag(NO_FEATURES)).toBeUndefined()
	})

	it("lists every feature in order", () => {
		expect(featuresFlag(ALL_FEATURES)).toBe("RGB,extkeys,clipboard")
	})

	it.each([
		[{ rgb: true, extkeys: false, clipboard: false }, "RGB"],
		[{ rgb: false, extkeys: true, clipboard: false }, "extkeys"],
		[{ rgb: false, extkeys: false, clipboard: true }, "clipboard"],
		[{ rgb: false, extkeys: true, clipboard: true }, "extkeys,clipboard"],
		[{ rgb: true, extkeys: true, clipboard: false }, "RGB,extkeys"],
	])("keeps the order for %j", (features, flag) => {
		expect(featuresFlag(features)).toBe(flag)
	})
})

describe("parseListOutput", () => {
	const row = (name: string, created: string, activity: string, attached: string, path: string) =>
		[name, created, activity, attached, path].join("\t")

	it("returns no sessions and no version for empty output", () => {
		expect(parseListOutput("")).toEqual({ sessions: [] })
	})

	it("returns no version when tmux is missing", () => {
		expect(parseListOutput("tmux=none\n")).toEqual({ sessions: [] })
	})

	it("returns no sessions when no server runs", () => {
		expect(parseListOutput("tmux=tmux 3.4\nno server running on /tmp/tmux-1000/kimchi\n")).toEqual({
			tmux: { major: 3, minor: 4 },
			sessions: [],
		})
	})

	it("parses one row", () => {
		const out = `tmux=tmux 3.4\n${row("fix-login", "1700000000", "1700000100", "1", "/home/sandbox/repo")}\n`
		expect(parseListOutput(out)).toEqual({
			tmux: { major: 3, minor: 4 },
			sessions: [
				{
					name: "fix-login",
					cwd: "/home/sandbox/repo",
					lastActivityAt: new Date(1_700_000_100_000),
					attachedClients: 1,
				},
			],
		})
	})

	it("parses three rows in order with attached counts 0 and 2", () => {
		const out = [
			"tmux=tmux 3.3a",
			row("a", "1", "2", "0", "/a"),
			row("b", "3", "4", "2", "/b"),
			row("c", "5", "6", "0", "/c"),
		].join("\n")
		const { sessions } = parseListOutput(out)
		expect(sessions.map((s) => [s.name, s.attachedClients, s.cwd])).toEqual([
			["a", 0, "/a"],
			["b", 2, "/b"],
			["c", 0, "/c"],
		])
	})

	describe("chat links", () => {
		const a = row("a", "1", "2", "0", "/a")
		const b = row("b", "1", "2", "0", "/b")
		const refs = (...lines: string[]) =>
			parseListOutput(["tmux=tmux 3.4", ...lines].join("\n")).sessions.map((s) => s.chatRef)

		it("links a session to its chat, before or after its row", () => {
			expect(refs(a, b, "chat=a\t047e9a")).toEqual(["047e9a", undefined])
			expect(refs("chat=b\t047e9a", a, b)).toEqual([undefined, "047e9a"])
		})

		it.each(["XYZ", "047e9", "047e9a1", "047E9A", "047e9a\tx", ""])("ignores the bad ref %j", (ref) => {
			expect(refs(a, `chat=a\t${ref}`)).toEqual([undefined])
		})

		it("has no link when a session reports two chats", () => {
			expect(refs(a, "chat=a\t047e9a", "chat=a\t89fb54")).toEqual([undefined])
		})

		it("accepts the same chat twice", () => {
			expect(refs(a, "chat=a\t047e9a", "chat=a\t047e9a")).toEqual(["047e9a"])
		})

		it("ignores a link for a session that is not listed", () => {
			expect(refs(a, "chat=gone\t047e9a")).toEqual([undefined])
		})
	})

	it("skips malformed rows", () => {
		const out = [
			"tmux=tmux 3.4",
			"a\t1\t2\t0", // too few fields
			row("Bad.Name", "1", "2", "0", "/x"),
			row("b", "nope", "2", "0", "/x"),
			row("c", "1", "2x", "0", "/x"),
			row("d", "1", "2", "-1", "/x"),
			"some noise",
			row("ok", "1", "2", "0", "/ok"),
		].join("\n")
		expect(parseListOutput(out).sessions.map((s) => s.name)).toEqual(["ok"])
	})

	it("keeps tabs inside the path", () => {
		const out = row("a", "1", "2", "0", "/home/sandbox/odd\tdir\tname")
		expect(parseListOutput(out).sessions[0]?.cwd).toBe("/home/sandbox/odd\tdir\tname")
	})

	it("handles CRLF line ends", () => {
		const out = `tmux=tmux 3.4\r\n${row("a", "1", "2", "0", "/a")}\r\n`
		expect(parseListOutput(out)).toMatchObject({ tmux: { minor: 4 }, sessions: [{ name: "a", cwd: "/a" }] })
	})

	it("uses the first tmux line only", () => {
		expect(parseListOutput("tmux=tmux 3.4\ntmux=none\n").tmux).toEqual({ major: 3, minor: 4 })
	})

	it("returns no version for an unreadable version line", () => {
		expect(parseListOutput("tmux=weird\n")).toEqual({ sessions: [] })
	})
})

describe("tmuxConfigText", () => {
	const UNCONDITIONAL = [
		'set -s default-terminal "tmux-256color"',
		"set -s escape-time 10",
		"set -s set-clipboard on",
		"set -s focus-events on",
		"set -s extended-keys on",
		"set -g status on",
		"set -g status-position bottom",
		"set -g status-style 'bg=colour236,fg=colour252'",
		"set -g status-left-length 60",
		"set -g status-right-length 80",
		"set -g status-left 'Ctrl+\\ leaves · kimchi keeps running  '",
		"set -g status-right '#{?#{e|<:#{client_width},80},,REMOTE WORKSPACE · #{@kimchi_workspace}}'",
		"set -g window-status-format ''",
		"set -g window-status-current-format ''",
		"unbind -n MouseDown3Status",
		"unbind -n MouseDown3StatusLeft",
		"unbind -n M-MouseDown3Status",
		"unbind -n M-MouseDown3StatusLeft",
		"set -g mouse on",
		"set -g history-limit 50000",
		"set -g prefix None",
		"set -g prefix2 None",
		"set -g window-size latest",
		"set -g set-titles on",
		'set -g set-titles-string "#{session_name} · #{@kimchi_workspace} (remote)"',
		"set-environment -g COLORTERM truecolor",
		"set-environment -g KIMCHI_TMUX 1",
		"bind -n 'C-\\' detach-client",
	]

	it("contains every unconditional line, one per line", () => {
		const lines = tmuxConfigText().split("\n")
		for (const line of UNCONDITIONAL) expect(lines).toContain(line)
	})

	it("has no attach hook, which would hide the notice", () => {
		expect(tmuxConfigText()).not.toContain("set-hook")
	})

	it("has no version-gated line", () => {
		expect(tmuxConfigText()).not.toContain(PASSTHROUGH_CONFIG_LINE)
		expect(tmuxConfigText()).not.toContain(CSI_U_CONFIG_LINE)
	})

	it("ends with a newline so appended lines start on their own line", () => {
		expect(tmuxConfigText().endsWith("\n")).toBe(true)
	})

	it("names the gated lines from the contract", () => {
		expect(PASSTHROUGH_CONFIG_LINE).toBe("set -g allow-passthrough on")
		expect(CSI_U_CONFIG_LINE).toBe("set -s extended-keys-format csi-u")
	})
})

describe("chatRefOf", () => {
	it("matches the socket name kimchi gives a chat", () => {
		const id = "01a263ff-b912-72d9-a558-a5bdb1047e9a"
		expect(chatRefOf(id)).toBe("047e9a")
		expect(refOf(id)).toBe(chatRefOf(id))
	})
})
