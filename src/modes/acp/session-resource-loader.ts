import { basename, dirname } from "node:path"
import {
	type AgentSession,
	DefaultResourceLoader,
	type ExtensionFactory,
	type InlineExtension,
	type ResourceDiagnostic,
	type ResourceLoader,
	type SettingsManager,
	type Skill,
} from "@earendil-works/pi-coding-agent"
import { nameExtensions } from "../../extensions/extension-names.js"
import { perfSubmitConfirmer } from "../../extensions/telemetry/perf/submit-mark.js"
import {
	buildSkillListBlock,
	cachedSkillListBlock,
	invalidateSkillListBlock,
	setCachedSkillListBlock,
} from "./skill-commands.js"

import type { AcpPrompt } from "./system-prompt.js"

/** The skill options of a DefaultResourceLoader (Pi does not export its options type). */
type SkillLoaderOptions = Pick<
	ConstructorParameters<typeof DefaultResourceLoader>[0],
	"noSkills" | "additionalSkillPaths"
>

/** Upstream reload options — derived from the interface so it cannot drift. */
type LoaderReloadOptions = Parameters<ResourceLoader["reload"]>[0]

/** Composes one ACP session's inline extensions with the submit confirmer after every input handler. */
export function composeAcpExtensionFactories(
	extensionFactories: readonly InlineExtension[],
	mcpExtension: ExtensionFactory | undefined,
	subagentExtension: InlineExtension | undefined,
): InlineExtension[] {
	return nameExtensions([
		...extensionFactories,
		...(mcpExtension ? [{ name: "mcp-adapter", factory: mcpExtension }] : []),
		...(subagentExtension
			? [
					typeof subagentExtension === "function"
						? { name: "acp-subagents", factory: subagentExtension }
						: { ...subagentExtension, name: "acp-subagents" },
				]
			: []),
		perfSubmitConfirmer,
	])
}

/**
 * Stable session loader adapter for ACP: fronts the real (main) loader while
 * keeping `getExtensions()` pointed at the LIVE extension set, and publishes
 * skills through a per-session discovery snapshot that skill refreshes
 * recompute WITHOUT reloading the main loader.
 *
 * Why: the ACP skill-refresh sweep used to call
 * `session.resourceLoader.reload()` + the private
 * `extendResourcesFromExtensions` bridge to pick up skill changes. A full
 * loader reload re-runs every inline extension factory (another MCP adapter,
 * another set of subscriptions, another session-start lifecycle) just to
 * re-read a directory listing. This adapter makes a skill refresh a
 * resources-only operation: a throwaway discovery loader (noExtensions, no
 * inline factories, no additional extension paths) scans the same cwd/agentDir with
 * the same trusted SettingsManager, the live runner's `resources_discover`
 * results are staged into it via the public `extendResources`, and only then
 * does `getSkills()` switch to the new snapshot.
 *
 * The append-system-prompt content is also served from this adapter (built
 * per call from the CURRENT skills with a per-adapter cache): the base
 * loader caches its append prompt at reload time, so cache invalidation
 * alone would leave the model reading a stale skill list until the next
 * full reload.
 */
export class AcpSessionResourceLoader implements ResourceLoader {
	private nativePrompt?: AcpPrompt
	private readonly mainLoader: DefaultResourceLoader
	private readonly discoveryCwd: string
	private readonly discoveryAgentDir: string
	private readonly discoverySettingsManager: SettingsManager
	private readonly discoverySkillOptions: SkillLoaderOptions
	private readonly baseAppend: () => string[]
	/**
	 * Committed skills snapshot — served by `getSkills()` once set. Undefined
	 * until the first refresh: the main loader's own skills (base scan +
	 * startup resources_discover) are the initial truth.
	 */
	private skillsSnapshot: { skills: Skill[]; diagnostics: ResourceDiagnostic[] } | undefined
	/** Serializes refreshes: each runs a full rescan after the previous one. */
	private refreshChain: Promise<void> = Promise.resolve()
	/** Bumped by every full reload and by dispose(): a refresh whose captured
	 *  generation no longer matches discards its result instead of committing
	 *  an obsolete snapshot. */
	private generation = 0
	/** Set when the owning session is disposed: refreshes stop publishing. */
	private disposed = false
	/** Resolves when the in-flight full reload completes; refreshes started
	 *  while a reload runs wait for it so they scan the reloaded state. */
	private reloadGate: Promise<void> | undefined

	constructor(options: {
		mainLoader: DefaultResourceLoader
		nativePrompt?: AcpPrompt
		cwd: string
		agentDir: string
		settingsManager: SettingsManager
		/** Use the same skill roots and discovery settings at startup and on refresh. */
		skillOptions?: SkillLoaderOptions
		/** ACP append base (CLI flag + `_meta["kimchi.dev"].appendSystemPrompt`). */
		baseAppend: () => string[]
	}) {
		this.nativePrompt = options.nativePrompt
		this.mainLoader = options.mainLoader
		this.discoveryCwd = options.cwd
		this.discoveryAgentDir = options.agentDir
		this.discoverySettingsManager = options.settingsManager
		this.discoverySkillOptions = options.skillOptions ?? {}
		this.baseAppend = options.baseAppend
	}

	getExtensions() {
		return this.mainLoader.getExtensions()
	}

	getSkills(): { skills: Skill[]; diagnostics: ResourceDiagnostic[] } {
		return this.skillsSnapshot ?? this.mainLoader.getSkills()
	}

	getPrompts() {
		return this.mainLoader.getPrompts()
	}

	getThemes() {
		return this.mainLoader.getThemes()
	}

	getAgentsFiles() {
		return this.mainLoader.getAgentsFiles()
	}

	hasNativePrompt(prompt: AcpPrompt | undefined): boolean {
		return this.nativePrompt?.mode === prompt?.mode && this.nativePrompt?.text === prompt?.text
	}

	setNativePrompt(prompt: AcpPrompt | undefined): void {
		this.nativePrompt = prompt
	}

	getSystemPrompt() {
		// Native ACP text is literal. The Pi CLI option can also name a local file.
		return this.nativePrompt?.mode === "override" ? this.nativePrompt.text : this.mainLoader.getSystemPrompt()
	}

	getSystemPromptSource() {
		return this.nativePrompt?.mode === "override" ? undefined : this.mainLoader.getSystemPromptSource()
	}

	/**
	 * ACP append content, computed per call: the configured base plus the
	 * skill-list block built from THIS adapter's current skills. The
	 * per-adapter cache (WeakMap) is invalidated by the refresh sweep, by
	 * resource changes (extendResources), and by full reloads, so a
	 * committed/reloaded skill set is reflected on the next prompt rebuild
	 * without a main-loader reload.
	 */
	getAppendSystemPrompt(): string[] {
		let block = cachedSkillListBlock(this)
		if (block === undefined) {
			try {
				block = buildSkillListBlock(this)
			} catch {
				// The block is non-essential; an empty one must not break the session.
				block = ""
			}
			setCachedSkillListBlock(this, block)
		}
		return [
			...this.baseAppend(),
			...(this.nativePrompt?.mode === "append" ? [this.nativePrompt.text] : []),
			...(block ? [block] : []),
		]
	}

	getAppendSystemPromptSources() {
		return this.mainLoader.getAppendSystemPromptSources()
	}

	extendResources(paths: Parameters<ResourceLoader["extendResources"]>[0]): void {
		this.mainLoader.extendResources(this.discoverySkillOptions.noSkills ? { ...paths, skillPaths: [] } : paths)
		// Resource changes alter the skill set the append block is built
		// from — the cached block must not outlive them.
		invalidateSkillListBlock(this)
	}

	async reload(options?: LoaderReloadOptions): Promise<void> {
		// In-flight refreshes (and any started against the pre-reload state)
		// discard their results: their snapshot could be obsolete next to the
		// reloaded extension set.
		this.generation++
		let gate: Promise<void> | undefined
		gate = (async () => {
			try {
				await this.mainLoader.reload(options)
				// An intentional full reload re-binds the extension set: reset the
				// discovery snapshot so the newly bound set's resources (applied
				// by the reload's own resources_discover pass) are exposed
				// normally, and drop the cached skill-list block so the append
				// prompt is rebuilt from the reloaded skills.
				this.skillsSnapshot = undefined
				invalidateSkillListBlock(this)
			} finally {
				if (this.reloadGate === gate) this.reloadGate = undefined
			}
		})()
		this.reloadGate = gate
		await gate
	}

	/**
	 * Stop publishing refresh results — called when the owning session is
	 * disposed. In-flight refreshes discard; later refreshSkills calls
	 * resolve without rescanning.
	 */
	dispose(): void {
		this.disposed = true
		this.generation++
	}

	/**
	 * Refresh skills without touching the live extension set. Builds a
	 * resources-only discovery loader, scans base sources (bundled,
	 * configured, project, Claude — same cwd, agent dir, and trusted settings
	 * as the session), stages the live runner's `resources_discover` results
	 * into it, and commits the new snapshot only after discovery succeeded —
	 * a failure keeps the previous snapshot (and the advertised palette).
	 *
	 * Refreshes are serialized per adapter; concurrent callers each get a
	 * full rescan in order. The outcome tells the caller whether the new
	 * snapshot was committed ("committed") or discarded because the adapter's
	 * lifecycle moved on — a full reload raced the pass, or the owning
	 * session was disposed while discovery was in flight ("discarded"): a
	 * late pass must not publish an obsolete snapshot or rebuild prompt
	 * options after disposal.
	 */
	refreshSkills(session: AgentSession): Promise<"committed" | "discarded"> {
		if (this.disposed) return Promise.resolve("discarded")
		const run = this.refreshChain.then(() => this.doRefreshSkills(session))
		// Keep the chain alive across failures so a later refresh is not
		// permanently wedged behind a rejected predecessor.
		this.refreshChain = run.then(
			() => undefined,
			() => undefined,
		)
		return run
	}

	private async doRefreshSkills(session: AgentSession): Promise<"committed" | "discarded"> {
		// A full reload started while this refresh waited for the refresh
		// slot: let it finish first so the scan sees the reloaded state.
		if (this.reloadGate) await this.reloadGate
		const generation = this.generation
		if (this.disposed) return "discarded"
		const discovery = new DefaultResourceLoader({
			cwd: this.discoveryCwd,
			agentDir: this.discoveryAgentDir,
			settingsManager: this.discoverySettingsManager,
			...this.discoverySkillOptions,
			// Resources-only: no extension loading, no inline factories, no
			// additional extension paths — the live set stays on the main loader.
			noExtensions: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
		})
		await discovery.reload()
		// Collect the live runner's extension contributions WITHOUT applying
		// anything: emitResourcesDiscover is the public, side-effect-free
		// query the private extendResourcesFromExtensions bridge starts from.
		// The bridge was used here before — it applies resources to the
		// session's loader AND rebuilds the session prompt before this
		// refresh could check lifecycle validity, so a disposed or reloaded
		// session was mutated anyway (skills applied to the live loader,
		// prompt rebuilt under a dead runner).
		const discovered = await session.extensionRunner.emitResourcesDiscover(this.discoveryCwd, "reload")
		// Lifecycle validity BEFORE any mutation: everything below touches
		// only the throwaway discovery loader and the snapshot field — the
		// session, its runner, and the main loader are left alone, so a
		// discarded pass publishes nothing and rebuilds no prompts.
		if (this.disposed || this.generation !== generation) return "discarded"
		if (!this.discoverySkillOptions.noSkills && discovered.skillPaths.length > 0) {
			discovery.extendResources({
				skillPaths: extensionResourcePaths(discovered.skillPaths),
				promptPaths: [],
				themePaths: [],
			})
		}
		this.skillsSnapshot = discovery.getSkills()
		return "committed"
	}
}

/** Mirrors upstream's private AgentSession.getExtensionSourceLabel +
 * core/source-info isSyntheticPath: the display source label for an
 * extension-contributed resource path (synthetic `<inline:...>`/`builtin:`
 * paths have no file behind them). Small and stable — swap for the upstream
 * helper if it is ever exported. */
function isSyntheticPath(path: string): boolean {
	return path.startsWith("builtin:") || path.startsWith("<")
}

function extensionSourceLabel(extensionPath: string): string {
	if (isSyntheticPath(extensionPath)) return `extension:${extensionPath.replace(/[<>]/g, "")}`
	const base = basename(extensionPath)
	return `extension:${base.replace(/\.(ts|js)$/, "")}`
}

/**
 * Maps resources_discover results to extendResources entries — the same
 * metadata the private AgentSession.buildExtensionResourcePaths attaches
 * (scope "temporary", origin "top-level", base dir for path resolution), so
 * staged extension contributions carry identical source metadata to the
 * ones the startup bridge applies.
 */
function extensionResourcePaths(
	entries: Array<{ path: string; extensionPath: string }>,
): NonNullable<Parameters<ResourceLoader["extendResources"]>[0]["skillPaths"]> {
	return entries.map((entry) => ({
		path: entry.path,
		metadata: {
			source: extensionSourceLabel(entry.extensionPath),
			scope: "temporary",
			origin: "top-level",
			baseDir: isSyntheticPath(entry.extensionPath) ? undefined : dirname(entry.extensionPath),
		},
	}))
}
