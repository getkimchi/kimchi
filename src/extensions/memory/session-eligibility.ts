/**
 * Process-level memory opt-out for standalone internal harness children.
 *
 * Deliberately NOT inferred from headless mode, ACP, or Agent-worker context:
 * programmatic user sessions and in-process workers can retain memory. Only a
 * trusted internal launcher marks its subprocess KIMCHI_MEMORY=off. This is a
 * final authority below resource policy and per-session enablement.
 */
export function memoryProcessEnabled(env: { KIMCHI_MEMORY?: string | undefined } = process.env): boolean {
	return env.KIMCHI_MEMORY !== "off"
}
