import type { ReviewNetworkBoundary } from "../review-runner/network-boundary.js"

/** Lightweight boundary for tests that need the real launcher/inside-env split.
 * It applies environment exactly once inside the command, not on host spawn. */
export function createReviewTestBoundary(): ReviewNetworkBoundary {
	return {
		kind: "sandbox-exec",
		wrap: (command, _worktree, options) => {
			if (!options?.environment) return command
			const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`
			const assignments = Object.entries(options.environment)
				.filter((entry): entry is [string, string] => entry[1] !== undefined)
				.map(([name, value]) => quote(`${name}=${value}`))
				.join(" ")
			return `/usr/bin/env -i ${assignments}${assignments ? " " : ""}/bin/sh -c ${quote(command)}`
		},
	}
}
