import { randomBytes } from "node:crypto"
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { formatUserReport, type UserReport } from "./user-report.js"

export function saveReport(
	dir: string,
	report: UserReport,
	leadingLines: readonly string[] = [],
	noteOnly = false,
): string {
	mkdirSync(dir, { recursive: true, mode: 0o700 })
	const timestamp = report.at.replace(/[-:]/g, "").replace("T", "-").slice(0, 15)
	const reportLines = noteOnly ? report.message.split(/\r?\n/) : formatUserReport(report)
	const contents = [...leadingLines, ...reportLines].join("\n")
	for (let attempt = 0; attempt < 20; attempt++) {
		const path = join(dir, `kimchi-report-${timestamp}-${randomBytes(2).toString("hex")}.txt`)
		try {
			writeFileSync(path, contents, { mode: 0o600, flag: "wx" })
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EEXIST") continue
			throw error
		}
		if (report.conversation !== undefined) {
			try {
				writeFileSync(path.replace(/\.txt$/, ".jsonl"), report.conversation.text, { mode: 0o600, flag: "wx" })
			} catch (error) {
				try {
					unlinkSync(path)
				} catch {
					// The original write error is the useful failure; cleanup is best-effort.
				}
				throw error
			}
		}
		if (report.log !== undefined) {
			try {
				writeFileSync(path.replace(/\.txt$/, ".log"), report.log.text, { mode: 0o600, flag: "wx" })
			} catch (error) {
				for (const written of [
					path,
					...(report.conversation !== undefined ? [path.replace(/\.txt$/, ".jsonl")] : []),
				]) {
					try {
						unlinkSync(written)
					} catch {
						// The original write error is the useful failure; cleanup is best-effort.
					}
				}
				throw error
			}
		}
		return path
	}
	throw new Error("Could not choose a unique report filename")
}
