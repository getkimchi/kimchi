import { formatWorkedDuration } from "../format.js"
import { type Category, classifyTool } from "./tool-category.js"

/** What the quiet-work status line says. Short and present tense. */
const VERBS: Record<Exclude<Category, "operation">, string> = {
	file: "Reading file",
	pattern: "Searching",
	directory: "Listing files",
	edit: "Editing file",
	command: "Running command",
	"web-fetch": "Fetching page",
	"web-search": "Searching the web",
	agent: "Running agent",
}

export function verbForTool(toolName: string, args: Record<string, unknown>): string {
	const category = classifyTool(toolName, args)
	return category === "operation" ? `Running ${toolName}` : VERBS[category]
}

export type ActivityPhase = "Thinking" | "Writing" | "Working"

/**
 * What the agent does now, for the status line. A running tool wins over the
 * stream phase; with several running, the newest one. The timer counts the
 * shown activity only, so it restarts when the shown verb changes and never
 * while the same verb stays.
 */
export class ActivityTracker {
	private phase: ActivityPhase = "Working"
	private readonly running: Array<{ id: string; verb: string }> = []
	private shown = "Working"
	private startedAt = 0

	startTool(id: string, verb: string, now: number): void {
		this.running.push({ id, verb })
		this.update(now)
	}

	endTool(id: string, now: number): void {
		const index = this.running.findIndex((tool) => tool.id === id)
		if (index === -1) return
		this.running.splice(index, 1)
		this.update(now)
	}

	setPhase(phase: ActivityPhase, now: number): void {
		this.phase = phase
		this.update(now)
	}

	/**
	 * Start clean: a run that ended may not have sent every tool end event,
	 * and the timer must count from this moment even though the verb stays.
	 */
	reset(now: number): void {
		this.running.length = 0
		this.phase = "Working"
		this.shown = "Working"
		this.startedAt = now
	}

	text(now: number): string {
		const elapsed = now - this.startedAt
		return elapsed < 1000 ? this.shown : `${this.shown}  ${formatWorkedDuration(elapsed)}`
	}

	private update(now: number): void {
		const verb = this.running.at(-1)?.verb ?? this.phase
		if (verb === this.shown) return
		this.shown = verb
		this.startedAt = now
	}
}
