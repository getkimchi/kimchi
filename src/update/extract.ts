import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { createReadStream, existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import { pipeline } from "node:stream/promises"
import { extract as tarExtract } from "tar"

/**
 * Verify the SHA-256 of `path` matches `expected` (raw bytes). Throws on
 * mismatch — that's a hard error, the binary on disk after rename would
 * otherwise be a tampered or partial download.
 */
export async function verifyChecksum(path: string, expected: Uint8Array): Promise<void> {
	const hash = createHash("sha256")
	await pipeline(createReadStream(path), hash)
	const actual = hash.digest()
	if (actual.length !== expected.length || !actual.equals(Buffer.from(expected))) {
		throw new Error(`checksum mismatch: expected ${hexEncode(expected)}, got ${actual.toString("hex")}`)
	}
}

/**
 * Extract the platform archive into a fresh temp dir preserving full directory structure.
 * Returns the root extraction directory; the caller is responsible for cleaning
 * it up. Archive structure is expected to be:
 *   extractedRoot/
 *   ├── bin/
 *   │   └── kimchi(.exe)
 *   └── share/
 *       └── kimchi/
 *           └── ... (supporting files)
 *
 * POSIX tar extraction blocks path traversal explicitly. Windows zip extraction
 * is only used after checksum verification against the release manifest.
 */
export async function extractArchive(archivePath: string): Promise<string> {
	if (process.platform === "win32") {
		return extractZip(archivePath)
	}
	return extractTarGz(archivePath)
}

export async function extractTarGz(archivePath: string): Promise<string> {
	const root = mkdtempSync(join(tmpdir(), "kimchi-update-"))
	await tarExtract({
		file: archivePath,
		cwd: root,
		// tar's filter accepts (path, entry) — we don't filter, just want the
		// default behavior, but we set strict to false so we don't blow up on
		// minor format quirks. Block path traversal explicitly.
		filter: (path) => !path.startsWith(".."),
	})
	return root
}

function extractZip(archivePath: string): string {
	const root = mkdtempSync(join(tmpdir(), "kimchi-update-"))
	const systemDir = join(process.env.SystemRoot ?? "C:\\Windows", "System32")
	const tar = join(systemDir, "tar.exe")
	try {
		if (existsSync(tar)) {
			// Both update directories share the system temp path. Keep it out of tar's
			// arguments because Windows bsdtar can misdecode non-ASCII paths there.
			execFileSync(tar, ["-xf", relative(root, archivePath)], { cwd: root })
		} else {
			const powerShellDir = join(systemDir, "WindowsPowerShell", "v1.0")
			// Windows environment variable names are case-insensitive, even when copied into a JS object.
			const env = Object.fromEntries(
				Object.entries(process.env).filter(([key]) => key.toLowerCase() !== "psmodulepath"),
			)
			execFileSync(
				join(powerShellDir, "powershell.exe"),
				[
					"-NoProfile",
					"-NonInteractive",
					"-Command",
					// DestinationPath accepts wildcard patterns, so quote its wildcard characters.
					"Expand-Archive -LiteralPath $env:KIMCHI_UPDATE_ZIP -DestinationPath ([WildcardPattern]::Escape($env:KIMCHI_UPDATE_DESTINATION)) -Force -ErrorAction Stop",
				],
				{
					env: {
						...env,
						PSModulePath: join(powerShellDir, "Modules"),
						KIMCHI_UPDATE_ZIP: archivePath,
						KIMCHI_UPDATE_DESTINATION: root,
					},
				},
			)
		}
	} catch (error) {
		rmSync(root, { recursive: true, force: true })
		throw error
	}
	return root
}

function hexEncode(bytes: Uint8Array): string {
	return Buffer.from(bytes).toString("hex")
}
