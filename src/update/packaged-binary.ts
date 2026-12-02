// No node:fs import here: the global test setup loads this through
// bash-parser.ts, and an fs-bound module there escapes per-file vi.mock.
import { basename, win32 } from "node:path"

/** The filename a packaged kimchi binary must carry, per platform. */
export function packagedBinaryName(platform: NodeJS.Platform = process.platform): string {
	return platform === "win32" ? "kimchi.exe" : "kimchi"
}

/** True when the executable path names the packaged kimchi binary. Used by
 *  the launch path and the background-update gate alike: an install would
 *  overwrite the interpreter in `pnpm dev` or any other renamed binary.
 *  The basename is platform-aware so the check is testable from any host. */
export function isPackagedBinaryExecPath(execPath: string, platform: NodeJS.Platform = process.platform): boolean {
	const base = platform === "win32" ? win32.basename(execPath) : basename(execPath)
	return base === packagedBinaryName(platform)
}
