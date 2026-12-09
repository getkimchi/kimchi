import { realpathSync } from "node:fs"
import { dirname, relative, resolve } from "node:path"

export interface ReviewPathOverrides {
	contextDir?: string
	outputDir?: string
}

export interface ReviewDirectories {
	contextDir: string
	outputDir: string
	/** Project root used only when a directory comes from the default, not a flag. */
	projectDir?: string
	contextDirIsDefault?: boolean
	outputDirIsDefault?: boolean
}

/** Resolve flag paths against the current session project. An absent flag uses
 * the project-local runtime directory; no home-directory fallback is allowed. */
export function resolveReviewDirectories(cwd: string, overrides: ReviewPathOverrides = {}): ReviewDirectories {
	const contextDirIsDefault = !overrides.contextDir
	const outputDirIsDefault = !overrides.outputDir
	return {
		projectDir: cwd,
		contextDir: resolve(cwd, overrides.contextDir || ".kimchi/review-context"),
		outputDir: resolve(cwd, overrides.outputDir || ".kimchi/review-output"),
		contextDirIsDefault,
		outputDirIsDefault,
	}
}

function canonicalPath(path: string): string {
	let ancestor = resolve(path)
	while (true) {
		try {
			return resolve(realpathSync(ancestor), relative(ancestor, path))
		} catch {
			const parent = dirname(ancestor)
			if (parent === ancestor) return path
			ancestor = parent
		}
	}
}

/** Canonicalize the effective owned paths, including before a new output root
 * exists. Outside-checkout paths are harmless to filtering and returned as-is. */
export function reviewOwnedDirectories(directories: ReviewDirectories): string[] {
	return [canonicalPath(directories.contextDir), canonicalPath(directories.outputDir)]
}
