/** Markdown evidence for the live checks (pasted into the upgrade PR body). */
import type { LiveReport } from "./cli.ts"

const mark = (ok: boolean) => (ok ? "✅" : "❌")

export function renderLive(r: LiveReport): string {
	const out: string[] = []
	out.push(`### Live checks: ${r.release.version} (release) → ${r.candidate.version} (candidate)`)
	out.push("")
	out.push(`Model: \`${r.model}\` · started ${r.startedAt}${r.finishedAt ? ` · finished ${r.finishedAt}` : ""}`)
	out.push("")
	if (r.gate) {
		out.push(r.gate.pass ? "**Gate: PASS** — no regressions." : `**Gate: FAIL** — ${r.gate.reasons.join("; ")}`)
		out.push("")
	}
	if (r.probe) {
		out.push("#### MCP compatibility matrix (deterministic, `kimchi mcp probe`)")
		out.push("")
		out.push("| Server | SDK / origin | Transport | Release | Candidate | Tools | Verdict |")
		out.push("| --- | --- | --- | --- | --- | --- | --- |")
		for (const c of r.probe.comparison) {
			const rel = r.probe.release.find((x) => x.server === c.server)
			const cand = r.probe.candidate.find((x) => x.server === c.server)
			out.push(
				`| ${c.server}${c.gating ? "" : " _(non-gating)_"} | ${rel?.sdk ?? ""} | ${rel?.transport ?? ""} | ${mark(c.release)} | ${mark(c.candidate)}${cand?.error ? ` ${cand.error.slice(0, 80)}` : ""} | ${rel?.toolCount ?? 0} → ${cand?.toolCount ?? 0}${c.sameSchemas ? "" : " (schemas differ)"} | ${c.verdict} |`,
			)
		}
		out.push("")
	}
	if (r.ab) {
		out.push("#### Real-model scenarios (A/B, passes/attempts)")
		out.push("")
		out.push("| Scenario | Covers | Release | Candidate | Verdict |")
		out.push("| --- | --- | --- | --- | --- |")
		for (const v of r.ab.verdicts) {
			out.push(
				`| ${v.scenario} | ${v.covers} | ${mark(v.release)} ${v.releaseAttempts} | ${mark(v.candidate)} ${v.candidateAttempts} | ${v.verdict} |`,
			)
		}
		out.push("")
		out.push(
			`Tokens: ${r.ab.usage.input.toLocaleString("en-US")} in / ${r.ab.usage.output.toLocaleString("en-US")} out`,
		)
		out.push("")
	}
	if (r.continuity) {
		const c = r.continuity
		out.push(`#### Upgrade continuity (release session resumed by candidate): ${c.pass ? "PASS" : "FAIL"}`)
		out.push("")
		out.push(`Builds recorded in the session: ${c.builds.join(" → ") || "—"}`)
		out.push("")
		out.push("| Step | Check | Result |")
		out.push("| --- | --- | --- |")
		for (const k of c.checks) {
			out.push(
				`| ${k.step} | ${k.name}${k.gating ? "" : " _(non-gating)_"} | ${mark(k.pass)}${k.detail ? ` ${k.detail.slice(0, 80)}` : ""} |`,
			)
		}
		out.push("")
		if (c.configDiff.length > 0) {
			out.push("<details><summary>Config files changed during the run</summary>")
			out.push("")
			for (const d of c.configDiff) {
				out.push(`**${d.file}**`)
				out.push("")
				out.push(`SHA-256 (truncated): \`${d.beforeSha ?? "not recorded"}\` → \`${d.afterSha ?? "not recorded"}\``)
				if (d.addedKeys?.length) out.push(`Added keys: ${d.addedKeys.map((key) => `\`${key}\``).join(", ")}`)
				if (d.removedKeys?.length) out.push(`Removed keys: ${d.removedKeys.map((key) => `\`${key}\``).join(", ")}`)
				if (d.changedKeys?.length) out.push(`Changed keys: ${d.changedKeys.map((key) => `\`${key}\``).join(", ")}`)
				if (!d.addedKeys?.length && !d.removedKeys?.length && !d.changedKeys?.length)
					out.push("No decoded key-level changes.")
				out.push("")
			}
			out.push("</details>")
			out.push("")
		}
	}
	return out.join("\n")
}
