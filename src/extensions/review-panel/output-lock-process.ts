// Test-only child-process fixture for shared review JSON synchronization.
import { updateReviewJson } from "./output.js"

const [path, mode, delayText] = process.argv.slice(2)
if (!path) throw new Error("output-lock-process needs a JSON file path")

try {
	await updateReviewJson(path, (current) => {
		const previous = (current ?? {}) as { count?: unknown; writers?: unknown }
		if (mode === "merge") return { count: (typeof previous.count === "number" ? previous.count : 0) + 1 }
		if (mode === "hold") {
			process.send?.({ type: "holding" })
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(delayText ?? "11000"))
			return { writers: [...(Array.isArray(previous.writers) ? previous.writers : []), "held"] }
		}
		throw new Error(`Unknown output-lock-process mode ${mode}`)
	})
	if (process.connected) process.disconnect()
} catch (error) {
	console.error(String(error))
	process.exitCode = 1
	if (process.connected) process.disconnect()
}
