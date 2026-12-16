// A copy of the Kimchi console's default for a new workspace (its "New workspace" page), so both
// suggest the same kind of name. Keep the lists in step with the console.
const ADJECTIVES = [
	"swift",
	"calm",
	"bright",
	"bold",
	"clever",
	"brave",
	"quiet",
	"lucid",
	"amber",
	"crisp",
	"eager",
	"fluent",
	"gentle",
	"noble",
	"plush",
	"radiant",
]

const NOUNS = [
	"falcon",
	"otter",
	"comet",
	"harbor",
	"meadow",
	"summit",
	"canyon",
	"ember",
	"willow",
	"juniper",
	"basalt",
	"cinder",
	"fjord",
	"grove",
	"lagoon",
	"prairie",
]

function pick(list: readonly string[], random: () => number): string {
	return list[Math.floor(random() * list.length) % list.length]
}

/** `<adjective>-<noun>-<4 hex>`, for example `noble-willow-281e`. */
export function defaultWorkspaceName(random: () => number = Math.random): string {
	const adjective = pick(ADJECTIVES, random)
	const noun = pick(NOUNS, random)
	const suffix = Math.floor(random() * 0x10000)
		.toString(16)
		.padStart(4, "0")
	return `${adjective}-${noun}-${suffix}`
}
