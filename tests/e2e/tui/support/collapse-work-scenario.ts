import { writeFileSync } from "node:fs"
import { join } from "node:path"
import type { FakeModel, FakeResponseScript } from "./fake-openai-server.js"

// One turn shared by the default-view and migration specs: thinking, a note,
// a read, a command, then the answer.

export const ALPHA = "ALPHA_DEFAULT_VIEW_CONTENT"
export const NOTE = "DEFAULT_VIEW_NOTE_MARKER"
export const FINAL = "DEFAULT_VIEW_COMPLETE"
export const SECRET = "SECRET_DEFAULT_VIEW_THOUGHT"
/** Slow enough for a spec to see the running state. */
export const SLOW_COMMAND = "sleep 3 && echo DEFAULT_VIEW_COMMAND_DONE"
/** For specs that only check the finished row. */
export const FAST_COMMAND = "echo DEFAULT_VIEW_COMMAND_DONE"

export const REASONING_MODELS: FakeModel[] = [
	{
		slug: "reasoner",
		displayName: "Fake Reasoner",
		provider: "ai-enabler",
		reasoning: true,
		input: ["text"],
		contextWindow: 128_000,
		maxTokens: 8_192,
	},
]

export function seedWorkFiles(workDir: string): void {
	writeFileSync(join(workDir, "a.txt"), `${ALPHA}\n`)
}

export const readCall = (id: string, index: number, path: string) => ({
	id,
	index,
	function: { name: "read", arguments: JSON.stringify({ path }) },
})

export function workTurnResponses(command: string): FakeResponseScript[] {
	return [
		{
			thinking: [`${SECRET} plan the read.`],
			stream: [NOTE],
			toolCalls: [readCall("r-a", 0, "a.txt")],
		},
		{ toolCalls: [{ id: "b-1", function: { name: "bash", arguments: JSON.stringify({ command }) } }] },
		{ stream: [FINAL] },
	]
}

/** Finished rows only: the bottom line's "✻ Worked for" does not count. */
export const finishedRows = (text: string) => text.match(/✓ (Worked for|Done)[^\n]*/g) ?? []

/** Any phrase the working status line can show. */
export const COOKING_PHRASE =
	/Stirring|Marinating|Chopping|Mixing the gochugaru|Salting the cabbage|Grinding spices|Packing the jar|Massaging the leaves|Reducing|Prepping aromatics|Simmering|Chilling|Seasoning|Tasting|Letting it rest|Rinsing|Building the brine|Cooking|Braising|Tossing everything together/
