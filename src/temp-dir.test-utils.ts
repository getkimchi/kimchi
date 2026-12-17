// Test-only temporary directories that clean up after themselves.
//
// A leaf module that only *.test.ts files import (like org-policy.test-utils.ts),
// so it never enters the production bundle.

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { onTestFinished } from "vitest"

/**
 * Create a fresh directory under the OS temp dir that is removed once the
 * current test finishes, whether it passed or failed. Call it from a test body
 * or from a helper the test calls, not from module scope or `beforeAll`.
 */
export function testTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix))
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
	return dir
}
