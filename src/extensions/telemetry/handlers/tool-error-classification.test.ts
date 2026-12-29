/**
 * Tests for the tool-error classification module.
 *
 * The fixture set (tool-error-classification.fixtures.json) is curated from
 * the real PostHog error-series export (27-Oct→3-Nov-2026): every fixture is
 * a literal production message, paired with the classification it must
 * produce. When a producer's wording changes, the fixture goes stale and
 * this suite fails — update the fixture together with the pattern.
 *
 * Producers whose message builders are not exported are covered by these
 * fixtures; direct tests cover their explicit contracts separately.
 */

import { parseCodemodeSource } from "@earendil-works/pi-codemode"
import { describe, expect, it } from "vitest"
import { SAFETY_LIMIT_REASON, USER_STOP_REASON } from "../../bash-background/process-registry.js"
import { throwIfTerminal } from "../../bash-background/terminal-status.js"
import {
	CLASSIFIER_INVALID_OUTPUT_BLOCK_REASON,
	CLASSIFIER_NO_MODEL_BLOCK_REASON,
	CLASSIFIER_NOT_CONFIGURED_BLOCK_REASON,
	CLASSIFIER_SUBAGENT_GUIDANCE,
	CLASSIFIER_UNAVAILABLE_BLOCK_REASON,
	classifierBlockReasonCodeTail,
} from "../../permissions/classifier-health.js"
import fixtures from "./tool-error-classification.fixtures.json" with { type: "json" }
import { classifyToolError } from "./tool-error-classification.js"

interface Fixture {
	tool: string
	message: string
	expect: { kind: string; message: string }
}

/** Narrow a classification to its command_outcome branch — the discriminated
 *  union carries commandOutcome only there. */
function asCommandOutcome(c: ReturnType<typeof classifyToolError>) {
	if (c.kind !== "command_outcome") throw new Error(`expected command_outcome, got ${c.kind}`)
	return c
}

const typedFixtures = fixtures as Fixture[]

describe("classifyToolError — fixture replay (real export messages)", () => {
	for (const f of typedFixtures) {
		it(`classifies ${f.expect.kind}: ${JSON.stringify(f.message.slice(0, 70))}`, () => {
			const c = classifyToolError(f.tool, f.message)
			expect(c.kind).toBe(f.expect.kind)
			expect(c.message).toBe(f.expect.message)
		})
	}

	it("every curated fixture maps to a known family (no raw fallback)", () => {
		for (const f of typedFixtures) {
			const c = classifyToolError(f.tool, f.message)
			// A recognized failure (mode flap) carries a canonical message; the
			// catch-all fallback would echo the raw text.
			const fellBack = c.kind === "failure" && c.message === f.message.slice(0, 300)
			expect(fellBack).toBe(false)
		}
	})

	it("collapses the curated set to a bounded set of canonical messages", () => {
		const distinct = new Set(typedFixtures.map((f) => f.expect.message))
		// ~40 canonical families covered the curated export through the 1.28.2
		// canonicalization; the 2026-11 gap-closing pass (fs errno, rg/fd,
		// codemode, ferment validation) raises the ceiling to 50. Growth beyond
		// that means a new pattern is emitting per-instance messages.
		expect(distinct.size).toBeLessThanOrEqual(50)
	})

	it("leaks no absolute path, ISO timestamp, or rate-limit window into canonical messages", () => {
		for (const f of typedFixtures) {
			const c = classifyToolError(f.tool, f.message)
			expect(c.message).not.toMatch(/(^|[^\w])\/(?:Users|home|tmp|Volumes)\//)
			expect(c.message).not.toMatch(/[CD]:[\\/]/)
			expect(c.message).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/)
			expect(c.message).not.toMatch(/until \d{4}-/)
		}
	})

	it("drops the classifier rate-limit timestamp and free-text reasons from attributes", () => {
		const c = classifyToolError(
			"write",
			"Classifier: classifier error: minimax-m3 model is rate limited until 2026-10-29T23:55:00Z (model=minimax-m3 tool=write) (no UI to confirm)",
		)
		expect(c.kind).toBe("blocked")
		expect(c.attrs?.failure_code).toBe("rate_limited")
		expect(c.attrs?.classifier_model).toBe("minimax-m3")
		expect(c.attrs?.classifier_tool).toBe("write")
		for (const v of Object.values(c.attrs ?? {})) {
			expect(String(v)).not.toContain("2026-10-29")
		}
	})

	it("retains classifier attribution before subagent approval guidance", () => {
		const c = classifyToolError(
			"write",
			"Classifier: classifier error: minimax-m3 model is rate limited until 2026-10-29T23:55:00Z (model=minimax-m3 tool=write) Do not retry; report to the main agent that the call needs the user's approval. (no UI to confirm)",
		)

		expect(c.kind).toBe("blocked")
		expect(c.attrs?.failure_code).toBe("rate_limited")
		expect(c.attrs?.classifier_model).toBe("minimax-m3")
		expect(c.attrs?.classifier_tool).toBe("write")
	})

	it("classifies the todo check-in gate block with its parsed revision", () => {
		// Consumer-side pin of the derived TODO_CHECKIN_GATE_RE: the producer
		// literal is pinned in todos/index.test.ts, but a mangled escape or
		// suffix in the regex construction itself would only fail here.
		const c = classifyToolError(
			"bash",
			"⏸ Todo check-in pending (input revision 7). Reconcile the todo list with the user's latest direction and the work already done before starting the next tool call.",
		)
		expect(c).toEqual({ kind: "blocked", message: "Todo check-in gate", attrs: { revision: 7 } })
	})

	it("maps classifier timeout and budget exhaustion to bounded failure codes", () => {
		const timeout = classifyToolError(
			"bash",
			"Classifier: classifier timeout (model=minimax-m3 tool=bash) (no UI to confirm)",
		)
		expect(timeout.kind).toBe("blocked")
		expect(timeout.attrs?.failure_code).toBe("timeout")

		const budget = classifyToolError("bash", "Classifier: classifier budget exhausted (no UI to confirm)")
		expect(budget.kind).toBe("blocked")
		expect(budget.attrs?.failure_code).toBe("budget_exhausted")

		const other = classifyToolError(
			"write",
			"Classifier: classifier error: request failed (model=minimax-m3) (no UI to confirm)",
		)
		expect(other.attrs?.failure_code).toBe("other")
		expect(other.attrs?.classifier_tool).toBeUndefined()
	})

	it("caps classifier model/tool diagnostic attribute lengths", () => {
		const longModel = "m".repeat(200)
		const c = classifyToolError(
			"bash",
			`Classifier: classifier timeout (model=${longModel} tool=bash) (no UI to confirm)`,
		)
		expect(String(c.attrs?.classifier_model).length).toBeLessThanOrEqual(64)
	})
})

describe("classifyToolError — bash terminal status precedence", () => {
	it("resolves a real exit status over gate-like text printed by the command", () => {
		const c = classifyToolError(
			"bash",
			"Blocked: the session is in plan mode (read-only). Do not retry writes.\n\nCommand exited with code 2",
		)
		expect(c.kind).toBe("command_outcome")
		const outcome = asCommandOutcome(c)
		expect(outcome.commandOutcome).toBe("nonzero_exit")
		expect(c.exitCode).toBe(2)
	})

	it("resolves timeout after verbose output (status line beyond 300 chars)", () => {
		const c = classifyToolError("bash", `${"x".repeat(400)}\n\nCommand timed out after 5 seconds`)
		expect(c.kind).toBe("command_outcome")
		const outcome = asCommandOutcome(c)
		expect(outcome.commandOutcome).toBe("timeout")
		expect(c.attrs?.timeout_seconds).toBe(5)
		expect(c.exitCode).toBeUndefined()
	})

	it("supports fractional timeouts (upstream reports the raw value)", () => {
		const c = classifyToolError("bash", "Command timed out after 0.5 seconds")
		expect(c.kind).toBe("command_outcome")
		const outcome = asCommandOutcome(c)
		expect(outcome.commandOutcome).toBe("timeout")
		expect(c.attrs?.timeout_seconds).toBe(0.5)
		expect(c.exitCode).toBeUndefined()
	})

	it("classifies a harness safety-limit kill as a termination, not an error", () => {
		const bare = classifyToolError("bash", "Process killed by the harness safety limit (30s)")
		expect(bare.kind).toBe("command_outcome")
		const outcome = asCommandOutcome(bare)
		expect(outcome.commandOutcome).toBe("terminated")
		expect(outcome.message).toBe("Command killed by harness safety limit")
		expect(outcome.exitCode).toBeUndefined()

		// After verbose output, like every other terminal status.
		const verbose = classifyToolError("bash", `${"x".repeat(400)}\n\nProcess killed by the harness safety limit (120s)`)
		expect(verbose.kind).toBe("command_outcome")
		expect(asCommandOutcome(verbose).commandOutcome).toBe("terminated")
	})

	it("resolves abort after verbose output", () => {
		const c = classifyToolError("bash", "partial output\n\nCommand aborted")
		expect(c.kind).toBe("aborted")
	})

	it("resolves termination without an exit code after output", () => {
		const c = classifyToolError("bash", "partial output\n\nCommand terminated without an exit code")
		expect(c.kind).toBe("command_outcome")
		const outcome = asCommandOutcome(c)
		expect(outcome.commandOutcome).toBe("terminated")
		expect(c.exitCode).toBeUndefined()
	})

	it("ignores nonterminal status-like text inside command output", () => {
		// A status line printed in the middle, with more output after it, is
		// command output — not the terminal status.
		const c = classifyToolError("bash", "Command exited with code 1\nmore output after that")
		expect(c.kind).toBe("failure")
		expect(c.message).toBe("Command exited with code 1\nmore output after that")
	})

	it("recognizes exit status variants 22 and 128 with real codes", () => {
		expect(classifyToolError("bash", "Command exited with code 22").exitCode).toBe(22)
		expect(classifyToolError("bash", "Command exited with code 128").exitCode).toBe(128)
	})

	it("treats bare Operation aborted as an exact match only", () => {
		expect(classifyToolError("read", "Operation aborted").kind).toBe("aborted")
		expect(classifyToolError("read", "Operation aborted by the user mid-flight").kind).toBe("failure")
	})
})

describe("classifyToolError — tool scoping (negative cases)", () => {
	it("does not apply edit patterns to the read tool", () => {
		const c = classifyToolError("read", "Could not find the exact text in /src/app.ts. The old text must match")
		expect(c.kind).toBe("failure")
	})

	it("does not apply path-probe patterns to the read tool", () => {
		const c = classifyToolError("read", "Path not found: /src/missing")
		expect(c.kind).toBe("failure")
	})

	it("does not apply read-specific canonicals to the find tool (shared fs family does)", () => {
		const c = classifyToolError("find", "ENOENT: no such file or directory, access '/src/missing'")
		// The read tool's family canonical ("Read path not found") must not
		// leak to find — but the shared fs errno family correctly
		// canonicalizes this shape for path tools too (review follow-up).
		expect(c.kind).toBe("model_mistake")
		expect(c.message).toBe("Path not found")
	})

	it("applies cross-tool harness gates on any tool", () => {
		const c = classifyToolError("write", "Declined by user")
		expect(c.kind).toBe("declined")
	})

	it("does not apply the codemode script-error family to other tools", () => {
		// A non-codemode tool whose output merely mentions the marker stays on
		// the raw fail-open fallback (tool-name guard).
		const msg = "step one done\n\nScript error:\nReferenceError: x is not defined"
		const c = classifyToolError("bash", msg)
		expect(c.kind).toBe("failure")
		expect(c.message).toBe(msg.slice(0, 300))
	})

	it("does not match the codemode marker without a line-start anchor", () => {
		// `Script error:` must start a line — text ending with "...Script error:"
		// without the trailing error line is not the upstream failure format.
		const c = classifyToolError("codemode", "partial output mentions Script error: somewhere")
		expect(c.kind).toBe("failure")
		expect(c.message).toBe("partial output mentions Script error: somewhere".slice(0, 300))
	})
})

describe("classifyToolError — set_model refusals", () => {
	const setModelFixtures = typedFixtures.filter((f) => f.tool === "set_model")

	it("keeps API-key and session-load failures on the raw fallback", () => {
		const messages = [
			"Failed to switch to private/model — no API key available for this model's provider.",
			"Could not load the latest session context. Retry the model switch after the current session update finishes.",
		]
		for (const message of messages) {
			expect(classifyToolError("set_model", message)).toEqual({ kind: "failure", message })
		}
	})

	it("does not apply set_model rules to another tool", () => {
		expect(setModelFixtures).toHaveLength(4)
		for (const f of setModelFixtures) {
			expect(classifyToolError("bash", f.message)).toEqual({ kind: "failure", message: f.message.slice(0, 300) })
		}
	})

	it("emits no attributes for recognized set_model refusals", () => {
		for (const f of setModelFixtures) {
			expect(classifyToolError("set_model", f.message).attrs).toBeUndefined()
		}
	})
})

describe("classifyToolError — fallback", () => {
	it("keeps today's behavior for unknown messages (first 300 chars)", () => {
		const long = "y".repeat(500)
		const c = classifyToolError("bash", long)
		expect(c.kind).toBe("failure")
		expect(c.message).toBe("y".repeat(300))
	})

	it("returns an empty failure message for empty input (caller supplies the fallback)", () => {
		const c = classifyToolError("read", "")
		expect(c.kind).toBe("failure")
		expect(c.message).toBe("")
	})

	it("never throws on nullish input", () => {
		expect(() => classifyToolError("read", undefined as unknown as string)).not.toThrow()
	})
})

describe("classifyToolError — attribute shape", () => {
	it("hashes file paths for edit/read/path families instead of exporting them", () => {
		const c = classifyToolError(
			"edit",
			"Could not find the exact text in /Users/x/secret.ts. The old text must match exactly including all whitespace and newlines.",
		)
		expect(c.kind).toBe("model_mistake")
		expect(c.message).toBe("Edit oldText not found")
		expect(c.attrs?.file_hash).toMatch(/^[0-9a-f]{12}$/)
		expect(JSON.stringify(c)).not.toContain("/Users/x/secret.ts")
	})

	it("carries edit_index, occurrences, offset, and revision as numbers", () => {
		const edit = classifyToolError(
			"multiedit",
			"Could not find edits[2] in /src/a.ts. The oldText must match exactly including all whitespace and newlines.",
		)
		expect(edit.attrs?.edit_index).toBe(2)
		const occ = classifyToolError("edit", "Found 3 occurrences of the text in /src/a.ts. The text must be unique.")
		expect(occ.attrs?.occurrences).toBe(3)
		const offset = classifyToolError("read", "Offset 1400 is beyond end of file (1342 lines total)")
		expect(offset.attrs?.offset).toBe(1400)
		const todo = classifyToolError("bash", "⏸ Todo check-in pending (input revision 7). Reconcile the todo list.")
		expect(todo.attrs?.revision).toBe(7)
	})

	it("caps the engine-validation tool attribute and keeps model-mistake messages canonical", () => {
		const longName = "t".repeat(200)
		const c = classifyToolError("bash", `Tool ${longName} not found`)
		expect(c.kind).toBe("model_mistake")
		expect(c.message).toBe("Tool not found")
		expect(String(c.attrs?.tool).length).toBeLessThanOrEqual(64)
	})
})

describe("classifyToolError — producer contract (bash-background terminal status)", () => {
	it("classifies the real safety-limit kill thrown by throwIfTerminal", () => {
		let thrown: unknown
		try {
			throwIfTerminal({ reason: SAFETY_LIMIT_REASON, exitCode: null }, "partial output", 120)
		} catch (err) {
			thrown = err
		}
		expect(thrown).toBeInstanceOf(Error)
		const c = classifyToolError("bash", (thrown as Error).message)
		expect(c.kind).toBe("command_outcome")
		expect(asCommandOutcome(c).commandOutcome).toBe("terminated")
		expect(c.message).toBe("Command killed by harness safety limit")
	})

	it("classifies the real user stop thrown by throwIfTerminal as an abort", () => {
		let thrown: unknown
		try {
			throwIfTerminal({ reason: USER_STOP_REASON, exitCode: null }, "partial output", 120)
		} catch (err) {
			thrown = err
		}
		expect(thrown).toBeInstanceOf(Error)
		const c = classifyToolError("bash", (thrown as Error).message)
		expect(c).toEqual({ kind: "aborted", message: "Command aborted" })
	})
})

describe("classifyToolError — clamp-annotated terminal statuses", () => {
	it("resolves the timeout status when the budget note follows it (real note text)", () => {
		const c = classifyToolError(
			"bash",
			"npm test\n\nCommand timed out after 1 seconds\nYou have reached your wall-clock time budget. The command above was killed by the harness time limit — not because the command was slow. Run only commands that finish within a second (commit your work, write out results) or reply with your final summary now. Do not retry commands.",
		)
		expect(c.kind).toBe("command_outcome")
		const outcome = asCommandOutcome(c)
		expect(outcome.commandOutcome).toBe("timeout")
		expect(c.attrs?.timeout_seconds).toBe(1)
		expect(c.exitCode).toBeUndefined()
	})

	it("resolves the timeout status under the close-to-budget note variant", () => {
		const c = classifyToolError(
			"bash",
			"output\n\nCommand timed out after 5 seconds\nYou are close to your wall-clock time budget — roughly 30s remain. Commands that take longer will be killed. Finish the change in progress or summarize your progress for the orchestrator now.",
		)
		expect(c.kind).toBe("command_outcome")
		expect(asCommandOutcome(c).commandOutcome).toBe("timeout")
		expect(c.attrs?.timeout_seconds).toBe(5)
	})
})

describe("classifyToolError — classifier gate free-text variants", () => {
	it("canonicalizes a free-text model reason wrapped by the no-UI gate", () => {
		const c = classifyToolError(
			"bash",
			"Classifier: this command appears to modify files outside the workspace (no UI to confirm)",
		)
		expect(c.kind).toBe("blocked")
		expect(c.message).toBe("Classifier unavailable — fail closed")
		expect(c.attrs?.failure_code).toBe("other")
		expect(c.attrs?.classifier_model).toBeUndefined()
	})

	it("canonicalizes the no-candidates reason", () => {
		const c = classifyToolError(
			"bash",
			"Classifier: no model available for classifier (no_candidates) (no UI to confirm)",
		)
		expect(c.kind).toBe("blocked")
		expect(c.attrs?.failure_code).toBe("other")
	})

	it("omits the model attribute when the tail is diagnostic-laden rather than a model id", () => {
		const c = classifyToolError(
			"bash",
			"Classifier: classifier returned unparseable output (model=kimi stopReason=stop text=garbage) (no UI to confirm)",
		)
		expect(c.kind).toBe("blocked")
		expect(c.message).toBe("Classifier unavailable — fail closed")
		// The strict (model=X tool=Y) extractor refuses space-laden tails:
		// no attr is better than a polluted one.
		expect(c.attrs?.classifier_model).toBeUndefined()
		expect(c.attrs?.failure_code).toBe("other")
	})
})

describe("classifyToolError — classifier outage fixed reasons", () => {
	it("keeps the outage block in the blocked bucket with its failure code", () => {
		const c = classifyToolError("bash", CLASSIFIER_UNAVAILABLE_BLOCK_REASON + classifierBlockReasonCodeTail("timeout"))
		expect(c.kind).toBe("blocked")
		expect(c.message).toBe("Classifier unavailable — fail closed")
		expect(c.attrs?.failure_code).toBe("timeout")
	})

	it("recognizes the subagent guidance variant and its failure code", () => {
		const c = classifyToolError(
			"write",
			CLASSIFIER_UNAVAILABLE_BLOCK_REASON +
				CLASSIFIER_SUBAGENT_GUIDANCE +
				classifierBlockReasonCodeTail("provider_error"),
		)
		expect(c.kind).toBe("blocked")
		expect(c.attrs?.failure_code).toBe("provider_error")
	})

	it("maps static and per-input failure codes through their fixed reasons", () => {
		const config = classifyToolError(
			"bash",
			CLASSIFIER_NOT_CONFIGURED_BLOCK_REASON + classifierBlockReasonCodeTail("no_api_key"),
		)
		expect(config.kind).toBe("blocked")
		expect(config.attrs?.failure_code).toBe("no_api_key")

		const invalid = classifyToolError(
			"bash",
			CLASSIFIER_INVALID_OUTPUT_BLOCK_REASON + classifierBlockReasonCodeTail("invalid_output"),
		)
		expect(invalid.kind).toBe("blocked")
		expect(invalid.attrs?.failure_code).toBe("invalid_output")
	})

	it.each([
		"",
		CLASSIFIER_SUBAGENT_GUIDANCE,
	])("keeps a missing-model block in the blocked bucket (guidance: %j)", (guidance) => {
		const c = classifyToolError(
			"bash",
			CLASSIFIER_NO_MODEL_BLOCK_REASON + guidance + classifierBlockReasonCodeTail("no_candidates"),
		)
		expect(c.kind).toBe("blocked")
		expect(c.attrs?.failure_code).toBe("no_candidates")
	})

	it("does not absorb unknown text appended to a known base", () => {
		const c = classifyToolError("bash", `${CLASSIFIER_UNAVAILABLE_BLOCK_REASON} unexpected free text`)
		expect(c.kind).not.toBe("blocked")
	})
})

describe("classifyToolError — current-version gates", () => {
	it("canonicalizes the current bash-tool-guard backgrounding block (segment dropped)", () => {
		const c = classifyToolError(
			"bash",
			"Bash-tool guard: blocked backgrounding (sleep 60 &) after a warning in this session. Use bash_control stop_handles. To override, disable the bash-tool-guard extension in resource settings.",
		)
		expect(c.kind).toBe("blocked")
		expect(c.message).toBe("Bash guard: backgrounding")
		expect(JSON.stringify(c)).not.toContain("sleep 60")
	})

	it("canonicalizes subcommand rule blocks and the bare fallback", () => {
		const blocked = classifyToolError("bash", "Subcommand blocked by rule: rm -rf /tmp/scratch")
		expect(blocked.kind).toBe("blocked")
		expect(blocked.message).toBe("Bash command blocked by rule")
		const denied = classifyToolError("bash", "Subcommand denied")
		expect(denied.kind).toBe("blocked")
		expect(denied.message).toBe("Bash command blocked by rule")
	})

	it("canonicalizes the plan-persona and bundled-skills write gates (path dropped)", () => {
		const persona = classifyToolError(
			"edit",
			'Plan persona: edit is restricted to .kimchi/plans/ files. The path "/Users/me/src/app.ts" is outside that scope.',
		)
		expect(persona.kind).toBe("blocked")
		expect(persona.message).toBe("Plan persona gate")
		expect(JSON.stringify(persona)).not.toContain("/Users/me")

		const skills = classifyToolError(
			"write",
			"Blocked: write inside the bundled skills directory is not allowed — it is the trust anchor for auto-allowed skill commands.",
		)
		expect(skills.kind).toBe("blocked")
		expect(skills.message).toBe("Bundled skills directory gate")
	})

	it("does not apply the write/edit gates to other tools", () => {
		const c = classifyToolError(
			"bash",
			'Plan persona: edit is restricted to .kimchi/plans/ files. The path "/Users/me/src/app.ts" is outside that scope.',
		)
		expect(c.kind).toBe("failure")
	})

	it("canonicalizes the resource-disabled and no-UI gates", () => {
		const resource = classifyToolError(
			"codemode",
			"codemode is disabled in Kimchi resources. Enable codemode from /resources.",
		)
		expect(resource.kind).toBe("blocked")
		expect(resource.message).toBe("Resource disabled")

		const noUi = classifyToolError("bash", "No UI to confirm permission")
		expect(noUi.kind).toBe("blocked")
		expect(noUi.message).toBe("No UI to confirm")
	})

	it("uses a tool-neutral canonical message for the find/grep/ls path family", () => {
		const c = classifyToolError("find", "Path not found: /Users/me/missing")
		expect(c.message).toBe("Path not found")
	})
})

function readCodemodeSourceError(source: string): string {
	try {
		parseCodemodeSource(source)
	} catch (error) {
		return error instanceof Error ? error.message : String(error)
	}
	throw new Error("Expected codemode source validation to fail")
}

describe("classifyToolError — codemode source validation", () => {
	it.each([
		{ name: "malformed options JSON", source: '// @options: {"timeout_ms": exfil_MARK}\ntext("x")' },
		{ name: "an unknown option", source: '// @options: {"exfil_MARK": 1}\ntext("x")' },
		{ name: "empty source", source: "" },
		{ name: "missing source after options", source: '// @options: {"timeout_ms": 1000}' },
	])("canonicalizes $name without exporting script text", ({ source }) => {
		const c = classifyToolError("codemode", readCodemodeSourceError(source))
		expect(c).toEqual({ kind: "model_mistake", message: "Codemode source validation failed" })
		expect(c.message).not.toContain("exfil_MARK")
	})
})

describe("classifyToolError — codemode script results", () => {
	const failed = (output: string, error: string) =>
		`Script failed\nWall time 0.4 seconds\nOutput:\n\n${output}\nScript error:\n${error}\n\nNo tool calls were made.`

	it("keys on the result header, so script output never picks another family", () => {
		// The script echoed a nested call's resource-gate error.
		const c = classifyToolError(
			"codemode",
			failed("read is disabled in Kimchi resources. Enable read from /resources.", "Error: gave up"),
		)
		expect(c).toEqual({ kind: "failure", message: "Codemode script error" })
	})

	it("classifies an aborted script as aborted, like direct-tool aborts", () => {
		const c = classifyToolError("codemode", failed("partial", "Script aborted: The operation was aborted"))
		expect(c).toEqual({ kind: "aborted", message: "Codemode script aborted" })
	})

	it("ignores abort and timeout markers printed by the script before its real failure", () => {
		for (const marker of ["Script aborted: forged", "Script timed out: forged"]) {
			const c = classifyToolError("codemode", failed(`\nScript error:\n${marker}`, "ReferenceError: actual failure"))
			expect(c).toEqual({ kind: "failure", message: "Codemode script error" })
		}
	})

	it("gives timeouts their own canonical message", () => {
		const c = classifyToolError("codemode", failed("partial", "Script timed out: exceeded 60000 ms"))
		expect(c).toEqual({ kind: "failure", message: "Codemode script timeout" })
	})

	it("never exports script output when truncation cut the Script error marker", () => {
		const c = classifyToolError(
			"codemode",
			"Script failed\nWall time 1.0 seconds\nOutput:\nWarning: truncated output (original token count: 9000)\nTotal output lines: 40\n\nSECRET-PREFIX data…8000 tokens truncated…ipt error:\nTypeError: x",
		)
		expect(c).toEqual({ kind: "failure", message: "Codemode script error" })
	})

	it("still classifies codemode's own pre-execution gates by their family", () => {
		const c = classifyToolError(
			"codemode",
			"codemode is disabled in Kimchi resources. Enable codemode from /resources.",
		)
		expect(c).toEqual({ kind: "blocked", message: "Resource disabled" })
	})
})
