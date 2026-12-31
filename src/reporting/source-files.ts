declare const __KIMCHI_SOURCE_FILES__: readonly string[] | undefined

const builtInSourceFiles =
	typeof __KIMCHI_SOURCE_FILES__ !== "undefined" &&
	Array.isArray(__KIMCHI_SOURCE_FILES__) &&
	__KIMCHI_SOURCE_FILES__.every((path) => typeof path === "string")
		? __KIMCHI_SOURCE_FILES__
		: []
let sourceFiles = new Set(builtInSourceFiles)

/** True when the path is exactly one of Kimchi's own source files, as a repository-relative path with forward slashes. */
export function isOwnSourceFile(path: unknown): path is string {
	return typeof path === "string" && sourceFiles.has(path)
}

/** Tests only: replace the list, or restore the built-in one with `undefined`. */
export function setSourceFilesForTests(paths: readonly string[] | undefined): void {
	sourceFiles = new Set(paths ?? builtInSourceFiles)
}
