import { resolve } from "node:path"
import {
	type ReportingConsentSnapshot,
	readReportingConsentSnapshot,
	setReportingConsent,
} from "@getkimchi/kimchi-bridge/reconcile"
import { lock } from "proper-lockfile"
import {
	adoptPrReportingConsent,
	clearPrReportingPolicy,
	configErrorMessage,
	hasPrReportingConflict,
	initializePrReportingConsent,
	inspectPrReportingConsent,
	type PrReportingConsent,
	type PrReportingSync,
	readPrReportingPolicy,
	readPrReportingPreferences,
	writePrReportingConflict,
	writePrReportingConsent,
	writePrReportingPolicy,
	writePrReportingSynchronized,
} from "../../config.js"
import { prReportingEnforcement } from "./policy.js"

export interface ConsentDecision {
	action:
		| "initialize"
		| "adopt-legacy"
		| "apply-config"
		| "synchronize"
		| "unchanged"
		| "conflict"
		| "blocked"
		| "stale"
	choice: PrReportingConsent
	expectedConfig?: PrReportingConsent
}

export type ConsentMigrationOutcome = "synchronized" | "unchanged" | "blocked" | "conflict" | "error"

/** Apply a config choice unless the legacy revision advanced, which makes its provenance ambiguous. */
function applyConfigDecision(
	config: PrReportingConsent,
	sync: PrReportingSync,
	legacy: ReportingConsentSnapshot,
): ConsentDecision {
	return legacy.legacyVersion > (sync.legacyVersion ?? -1)
		? { action: "conflict", choice: config }
		: { action: "apply-config", choice: config }
}

/**
 * A legacy value that changed under an unchanged config choice is another build's explicit choice,
 * unless it became "off". Routine queue writes store this build's own fail-closed answer as an
 * explicit "off" (while a mirror write is pending, the config is unreadable or the two sides
 * disagree), and nothing in state.json tells that from an older build's opt-out. Adopting it
 * would silently replace the user's choice, so it pauses with a conflict instead; either way no
 * upload happens until the user chooses again.
 */
function changedLegacyDecision(
	config: PrReportingConsent,
	sync: PrReportingSync,
	legacy: ReportingConsentSnapshot,
): ConsentDecision {
	return legacy.choice === "off"
		? { action: "conflict", choice: config }
		: { action: "adopt-legacy", choice: legacy.choice, expectedConfig: sync.config }
}

/** Classify which side changed without inferring a winner from ambiguous provenance. */
export function decidePrReportingSync(input: {
	config: PrReportingConsent | undefined
	sync: PrReportingSync | undefined
	legacy: ReportingConsentSnapshot
	invalidSync: boolean
}): ConsentDecision {
	const legacy = input.legacy
	if (input.invalidSync) return { action: "conflict", choice: input.config ?? "off" }
	if (input.sync?.state === "conflict") return { action: "blocked", choice: input.config ?? "off" }
	if (!input.config) return { action: "initialize", choice: legacy.choice }
	if (!input.sync) {
		return input.config === legacy.choice
			? { action: "synchronize", choice: input.config }
			: { action: "conflict", choice: input.config }
	}
	const sync = input.sync
	const config = input.config
	if (typeof sync.legacyVersion === "number" && legacy.legacyVersion < sync.legacyVersion) {
		return { action: "stale", choice: config }
	}
	if (sync.state === "synchronized" && config === sync.config && legacy.choice === sync.legacy) {
		return { action: "unchanged", choice: config }
	}
	if (sync.state === "pending") {
		if (config !== sync.config) {
			if (legacy.choice === config) return { action: "synchronize", choice: config }
			return legacy.choice === sync.legacy
				? applyConfigDecision(config, sync, legacy)
				: { action: "conflict", choice: config }
		}
		if (legacy.choice === config) return { action: "synchronize", choice: config }
		if (sync.legacy === null || sync.legacyVersion === null) {
			return legacy.choice === "follow-telemetry"
				? { action: "apply-config", choice: config }
				: { action: "conflict", choice: config }
		}
		if (legacy.choice === sync.legacy) {
			// state.version also advances for routine queue writes, so an advanced version with the
			// recorded value is ambiguous: it may hide an interleaved consent round-trip. Fail closed.
			return applyConfigDecision(config, sync, legacy)
		}
		if (legacy.legacyVersion > sync.legacyVersion) return changedLegacyDecision(config, sync, legacy)
		return { action: "conflict", choice: config }
	}
	if (config === legacy.choice) return { action: "synchronize", choice: config }
	if (config !== sync.config && legacy.choice === sync.legacy) {
		return applyConfigDecision(config, sync, legacy)
	}
	if (config === sync.config && legacy.choice !== sync.legacy && legacy.legacyVersion > (sync.legacyVersion ?? -1)) {
		return changedLegacyDecision(config, sync, legacy)
	}
	return { action: "conflict", choice: config }
}

/**
 * Record a conflict and, once it is durably recorded, pause the legacy mirror as well. Older builds
 * and the bundled plugins decide from state.json alone, so a mirror that still says "on" would keep
 * them uploading while this build reports the choice as paused. Both inputs stay in the record. A
 * conflict that could not be written (an unreadable config) blocks this process only and leaves the
 * mirror as last synchronized.
 */
async function recordPrReportingConflict(
	agentDir: string,
	choice: PrReportingConsent,
	legacy: ReportingConsentSnapshot,
	configPath: string | undefined,
	pauseMirror = true,
): Promise<void> {
	writePrReportingConflict(choice, legacy, configPath)
	if (!pauseMirror || legacy.choice === "off" || readPrReportingPreferences(configPath).sync?.state !== "conflict")
		return
	try {
		await setReportingConsent(agentDir, "off")
	} catch (error) {
		console.error(`kimchi: could not pause the legacy reporting mirror: ${configErrorMessage(error)}`)
	}
}

/** Apply a choice, treating an identical choice that landed meanwhile as fulfilled. */
async function applyPrReportingChoice(
	agentDir: string,
	choice: PrReportingConsent,
	configPath: string | undefined,
	expectedLegacyVersion?: number,
): Promise<void> {
	try {
		await setReportingConsent(agentDir, choice, { expectedLegacyVersion })
	} catch (error) {
		const current = await readReportingConsentSnapshot(agentDir)
		if (current.choice !== choice) throw error
		writePrReportingSynchronized(choice, current, configPath)
		return
	}
	const current = await readReportingConsentSnapshot(agentDir)
	if (current.choice !== choice) {
		// A concurrent change is not a synchronized root for this command.
		await recordPrReportingConflict(agentDir, choice, current, configPath)
		throw new Error("legacy reporting choice changed while applying consent")
	}
	writePrReportingSynchronized(choice, current, configPath)
}

/** Reconcile only through validated public readers and guarded preference writes. */
async function reconcileStoredPrReportingConsent(
	agentDir: string,
	configPath?: string,
	allowLegacyAdoption = true,
): Promise<ConsentMigrationOutcome> {
	try {
		for (let attempt = 0; attempt < 2; attempt++) {
			const legacy = await readReportingConsentSnapshot(agentDir)
			const preferences = readPrReportingPreferences(configPath)
			if (hasPrReportingConflict(configPath)) return "blocked"
			const decision = decidePrReportingSync({
				config: preferences.consent,
				sync: preferences.sync,
				legacy,
				invalidSync: preferences.invalidSync,
			})
			if (decision.action === "stale") {
				if (attempt === 0) continue
				await recordPrReportingConflict(agentDir, decision.choice, legacy, configPath)
				return "conflict"
			}
			switch (decision.action) {
				case "initialize":
					initializePrReportingConsent(decision.choice, configPath, legacy)
					return "synchronized"
				case "adopt-legacy":
					// A forced mirror is a policy artifact, never another user's explicit opt-in.
					if (!allowLegacyAdoption) return "blocked"
					if (!decision.expectedConfig) throw new Error("missing config revision for legacy adoption")
					adoptPrReportingConsent(decision.choice, decision.expectedConfig, legacy, configPath)
					return "synchronized"
				case "apply-config":
					await applyPrReportingChoice(agentDir, decision.choice, configPath, legacy.legacyVersion)
					return "synchronized"
				case "synchronize":
					writePrReportingSynchronized(decision.choice, legacy, configPath)
					return "synchronized"
				case "unchanged":
					return "unchanged"
				case "blocked":
					return "blocked"
				case "conflict":
					await recordPrReportingConflict(agentDir, decision.choice, legacy, configPath)
					return "conflict"
			}
		}
		console.error("kimchi: legacy reporting version moved backward during reconciliation")
		return "error"
	} catch (error) {
		console.error(`kimchi: could not reconcile PR reporting consent: ${configErrorMessage(error)}`)
		return "error"
	}
}

function enforcementAfterRelease(): "on" | "off" | undefined {
	return prReportingEnforcement()
}

/** Serialize reporting preference and policy changes, including all awaited work. */
async function withPrReportingLock<T>(
	agentDir: string,
	operation: () => Promise<T>,
	unenforcedFallback?: () => Promise<T>,
): Promise<T> {
	let held = false
	try {
		const release = await lock(resolve(agentDir), {
			lockfilePath: resolve(agentDir, ".pr-reporting-consent.lock"),
			retries: { retries: 40, minTimeout: 10, maxTimeout: 80 },
		})
		held = true
		try {
			return await operation()
		} finally {
			await release().catch((error) => {
				console.error(`kimchi: could not release PR reporting consent lock: ${configErrorMessage(error)}`)
			})
		}
	} catch (error) {
		// Preserve legacy, in-memory conflict handling when the config root is read-only.
		if (held || !unenforcedFallback || !(error instanceof Error && "code" in error && error.code === "EACCES"))
			throw error
		console.error(`kimchi: could not acquire PR reporting consent lock: ${configErrorMessage(error)}`)
		return unenforcedFallback()
	}
}

function requiresReportingLock(configPath?: string): boolean {
	const policy = readPrReportingPolicy(configPath)
	return prReportingEnforcement() !== undefined || policy.policy !== undefined || policy.invalid
}

/** Acquisition failure permits a read-only assessment, never preference adoption or mirror writes. */
async function reconcileReadonlyPrReportingConsent(
	agentDir: string,
	configPath?: string,
): Promise<ConsentMigrationOutcome> {
	if (requiresReportingLock(configPath)) throw new Error("reporting policy requires its consent lock")
	const legacy = await readReportingConsentSnapshot(agentDir)
	const preferences = readPrReportingPreferences(configPath)
	// Policy may have engaged while the snapshot was awaiting I/O. Never inherit that mirror now.
	if (requiresReportingLock(configPath)) throw new Error("reporting policy requires its consent lock")
	if (hasPrReportingConflict(configPath)) return "blocked"
	const decision = decidePrReportingSync({
		config: preferences.consent,
		sync: preferences.sync,
		legacy,
		invalidSync: preferences.invalidSync,
	})
	switch (decision.action) {
		case "blocked":
			return "blocked"
		case "unchanged":
		case "synchronize":
			return "unchanged"
		case "conflict":
		case "stale":
			await recordPrReportingConflict(agentDir, decision.choice, legacy, configPath, false)
			return "conflict"
		case "initialize":
			return !preferences.consent && legacy.choice === "follow-telemetry" ? "unchanged" : "error"
		case "adopt-legacy":
		case "apply-config":
			return "error"
	}
}

/** Repair both a failed mirror write and an overtaken value, never recording a new user choice. */
async function synchronizeEnforcedMirror(agentDir: string, enforcement: "on" | "off"): Promise<void> {
	const legacy = await readReportingConsentSnapshot(agentDir)
	if (legacy.choice === enforcement) return
	await setReportingConsent(agentDir, enforcement, { expectedLegacyVersion: legacy.legacyVersion })
}

async function releasePrReportingPolicy(
	agentDir: string,
	choice: PrReportingConsent,
	configPath?: string,
): Promise<ConsentMigrationOutcome> {
	const relocked = enforcementAfterRelease()
	if (!relocked) {
		clearPrReportingPolicy(configPath)
		return "synchronized"
	}
	writePrReportingPolicy(relocked, choice, configPath)
	await synchronizeEnforcedMirror(agentDir, relocked)
	return "unchanged"
}

async function retainConflictForRelease(
	agentDir: string,
	configPath: string | undefined,
): Promise<ConsentMigrationOutcome> {
	// Preserve the original conflicting inputs verbatim; only the activation record is cleared.
	const enforced = enforcementAfterRelease()
	if (enforced) {
		await synchronizeEnforcedMirror(agentDir, enforced)
		return "unchanged"
	}
	try {
		await setReportingConsent(agentDir, "off")
	} catch (error) {
		console.error(`kimchi: could not pause the legacy reporting mirror after a conflict: ${configErrorMessage(error)}`)
	}
	const relocked = enforcementAfterRelease()
	if (relocked) {
		await synchronizeEnforcedMirror(agentDir, relocked)
		return "unchanged"
	}
	clearPrReportingPolicy(configPath)
	return "conflict"
}

/** Apply or release organization enforcement without turning its mirror into a new user choice. */
export async function reconcilePrReportingConsent(
	agentDir: string,
	configPath?: string,
): Promise<ConsentMigrationOutcome> {
	try {
		return await withPrReportingLock(
			agentDir,
			() => reconcilePrReportingConsentWithinLock(agentDir, configPath),
			() => reconcileReadonlyPrReportingConsent(agentDir, configPath),
		)
	} catch (error) {
		console.error(`kimchi: could not reconcile PR reporting policy: ${configErrorMessage(error)}`)
		return "error"
	}
}

async function reconcilePrReportingConsentWithinLock(
	agentDir: string,
	configPath?: string,
): Promise<ConsentMigrationOutcome> {
	const enforcement = prReportingEnforcement()
	const current = readPrReportingPolicy(configPath)
	if (!current.policy && !current.invalid && !enforcement)
		return reconcileStoredPrReportingConsent(agentDir, configPath)
	try {
		if (current.invalid) {
			if (enforcement) throw new Error("Invalid PR reporting policy metadata")
			const preferences = readPrReportingPreferences(configPath)
			if (hasPrReportingConflict(configPath)) return await retainConflictForRelease(agentDir, configPath)
			if (preferences.invalidSync) return reconcileStoredPrReportingConsent(agentDir, configPath)
			const legacy = await readReportingConsentSnapshot(agentDir)
			const choice = preferences.consent ?? "off"
			await applyPrReportingChoice(agentDir, choice, configPath, legacy.legacyVersion)
			return releasePrReportingPolicy(agentDir, choice, configPath)
		}
		const preferences = readPrReportingPreferences(configPath)
		const legacy = await readReportingConsentSnapshot(agentDir)
		if (enforcement) {
			if (current.policy) {
				await synchronizeEnforcedMirror(agentDir, enforcement)
				if (current.policy.enforcement !== enforcement)
					writePrReportingPolicy(enforcement, current.policy.previous, configPath)
				return "unchanged"
			}
			const outcome = await reconcileStoredPrReportingConsent(agentDir, configPath, false)
			if (outcome === "error") return outcome
			const concurrentPolicy = readPrReportingPolicy(configPath)
			if (concurrentPolicy.invalid) throw new Error("Invalid PR reporting policy metadata")
			if (concurrentPolicy.policy) {
				if (concurrentPolicy.policy.enforcement !== enforcement)
					writePrReportingPolicy(enforcement, concurrentPolicy.policy.previous, configPath)
				await synchronizeEnforcedMirror(agentDir, enforcement)
				return "unchanged"
			}
			// Re-read after initialization so a first-time choice is recorded, not the off fallback.
			const choice = readPrReportingPreferences(configPath).consent ?? "off"
			writePrReportingPolicy(enforcement, choice, configPath)
			// A live reporting pass caches the mirror rather than this policy metadata. Advance it
			// to the enforced state after saving restoration metadata, without changing the choice.
			await synchronizeEnforcedMirror(agentDir, enforcement)
			return outcome
		}
		const choice = current.policy?.previous ?? preferences.consent
		if (!choice) throw new Error("Missing PR reporting choice before enforcement")
		if (preferences.sync?.state === "conflict" || hasPrReportingConflict(configPath))
			return await retainConflictForRelease(agentDir, configPath)
		if (preferences.invalidSync) {
			await recordPrReportingConflict(agentDir, choice, legacy, configPath)
			const relocked = enforcementAfterRelease()
			if (relocked) {
				await synchronizeEnforcedMirror(agentDir, relocked)
				return "unchanged"
			}
			clearPrReportingPolicy(configPath)
			return "conflict"
		}
		if (preferences.consent !== choice) writePrReportingConsent(choice, configPath, legacy)
		await applyPrReportingChoice(agentDir, choice, configPath, legacy.legacyVersion)
		return releasePrReportingPolicy(agentDir, choice, configPath)
	} catch (error) {
		console.error(`kimchi: could not reconcile PR reporting policy: ${configErrorMessage(error)}`)
		return "error"
	}
}

/**
 * Between starts, retry what a start would settle: a mirror write that did not land, or a choice
 * another build made meanwhile. The other holds need the user or a readable config, and
 * reconciling them here would only record a conflict over a state that may repair itself.
 * Returns undefined when there was nothing to retry.
 */
export async function settlePrReportingConsent(
	agentDir: string,
	configPath?: string,
): Promise<ConsentMigrationOutcome | undefined> {
	if (prReportingEnforcement() || readPrReportingPolicy(configPath).policy)
		return reconcilePrReportingConsent(agentDir, configPath)
	const hold = inspectPrReportingConsent(configPath, agentDir).hold
	if (hold !== "pending" && hold !== "mismatch") return undefined
	return reconcilePrReportingConsent(agentDir, configPath)
}

/** An explicit on/off command records its pending intent before applying the mirror. */
export async function choosePrReportingConsent(
	agentDir: string,
	choice: Exclude<PrReportingConsent, "follow-telemetry">,
	configPath?: string,
): Promise<ConsentMigrationOutcome> {
	if (prReportingEnforcement()) return "unchanged"
	try {
		return await withPrReportingLock(agentDir, async () => {
			if (prReportingEnforcement()) return "unchanged"
			let before: ReportingConsentSnapshot | undefined
			try {
				before = await readReportingConsentSnapshot(agentDir)
			} catch (error) {
				console.error(`kimchi: could not read legacy reporting consent before a command: ${configErrorMessage(error)}`)
			}
			writePrReportingConsent(choice, configPath, before)
			if (!before) {
				console.error("kimchi: legacy reporting consent was not observed; the mirror write was not attempted")
				return "error"
			}
			await applyPrReportingChoice(agentDir, choice, configPath, before.legacyVersion)
			if (readPrReportingPolicy(configPath).policy) clearPrReportingPolicy(configPath)
			return "synchronized"
		})
	} catch (error) {
		console.error(`kimchi: could not apply PR reporting choice: ${configErrorMessage(error)}`)
		return "error"
	}
}
