import { base64Spec } from "./base64.js"
import { batSpec } from "./bat.js"
import { dateSpec } from "./date.js"
import { diffSpec } from "./diff.js"
import { fdSpec } from "./fd.js"
import { fileSpec } from "./file.js"
import { findSpec } from "./find.js"
import { hostnameSpec } from "./hostname.js"
import { plainSpecs } from "./plain.js"
import { printfSpec } from "./printf.js"
import { rgSpec } from "./rg.js"
import { sortSpec } from "./sort.js"
import { testSpec } from "./test.js"
import { treeSpec } from "./tree.js"
import type { ToolSpec } from "./types.js"
import { uniqSpec } from "./uniq.js"
import { yqSpec } from "./yq.js"

export const TOOL_MODULES: Readonly<Record<string, readonly ToolSpec[]>> = {
	plain: plainSpecs,
	printf: [printfSpec],
	date: [dateSpec],
	find: [findSpec],
	hostname: [hostnameSpec],
	diff: [diffSpec],
	base64: [base64Spec],
	uniq: [uniqSpec],
	sort: [sortSpec],
	file: [fileSpec],
	tree: [treeSpec],
	yq: [yqSpec],
	fd: [fdSpec],
	rg: [rgSpec],
	bat: [batSpec],
	test: [testSpec],
}

const allSpecs = Object.values(TOOL_MODULES).flat()
const programs = new Map<string, ToolSpec>()
for (const spec of allSpecs) {
	for (const name of spec.names) programs.set(name, spec)
}

export function getProgramSpec(name: string): ToolSpec | undefined {
	return programs.get(name)
}

export const REGISTRY_UNSAFE_ENV_NAMES: ReadonlySet<string> = new Set(
	allSpecs.flatMap((spec) => spec.unsafeEnv ?? []).map((name) => name.toUpperCase()),
)
export const REGISTRY_UNSAFE_ENV_PREFIXES: readonly string[] = [
	...new Set(allSpecs.flatMap((spec) => spec.unsafeEnvPrefixes ?? []).map((prefix) => prefix.toUpperCase())),
]
