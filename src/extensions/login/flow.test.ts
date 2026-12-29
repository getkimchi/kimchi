import { initTheme, LoginDialogComponent, type ModelRegistry } from "@earendil-works/pi-coding-agent"
import type { TUI } from "@earendil-works/pi-tui"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

import { REGIONS } from "../../regions.js"
import { createContext } from "../__mocks__/context.js"
import { setExperimentalFeaturesEnabled } from "../experimental.js"
import {
	createRegionSelector,
	formatSubscriptionCatalogRefreshMessage,
	formatSubscriptionNoModelsMessage,
	KIMCHI_ACCOUNT_LABEL,
	KIMCHI_API_KEY_LABEL,
	KIMCHI_SSO_LABEL,
	loginMethodChoices,
	orderedLoginRegions,
	regionChoiceRequired,
	SUBSCRIPTION_LABEL,
	SwappableAuthComponent,
	showSubscriptionLoginWithExtensionUI,
} from "./flow.js"

beforeAll(() => {
	initTheme("default")
})

function createTui(): TUI {
	return { requestRender: vi.fn() } as unknown as TUI
}

describe("subscription login feedback", () => {
	it("gives account-specific next steps instead of pointing to an empty /model picker", () => {
		const message = formatSubscriptionNoModelsMessage("OpenAI Codex")
		expect(message).toContain("no models are available for your account")
		expect(message).toContain("Check your subscription or contact your Kimchi administrator")
		expect(message).not.toContain("Use /model")
	})

	it("gives retry guidance when the catalog cannot be refreshed", () => {
		expect(formatSubscriptionCatalogRefreshMessage("OpenAI Codex")).toBe(
			"OpenAI Codex login completed, but its model catalog could not be refreshed. Retry or run /reload.",
		)
	})

	it.each([
		{ outcome: "empty feed", refresh: async () => ({ aborted: false, errors: new Map() }), retryGuidance: false },
		{
			outcome: "failed refresh",
			refresh: async () => ({ aborted: false, errors: new Map([["test-subscription", new Error("offline")]]) }),
			retryGuidance: true,
		},
	])("distinguishes a $outcome in the extension-UI login path", async ({ refresh, retryGuidance }) => {
		const ctx = createContext()
		ctx.modelRegistry = {
			authStorage: {
				getOAuthProviders: () => [{ id: "test-subscription", name: "Test Subscription" }],
				login: vi.fn().mockResolvedValue({ type: "oauth" }),
			},
			refresh: vi.fn(refresh),
			getAvailable: vi.fn().mockReturnValue([]),
		} as unknown as ModelRegistry
		const custom = ctx.ui.custom as unknown as ReturnType<typeof vi.fn>
		let dialogCount = 0
		custom.mockImplementation(
			(factory: (...args: never[]) => { handleInput(data: string): void }) =>
				new Promise((resolve) => {
					const dialog = factory(...([createTui(), ctx.ui.theme, {}, resolve] as never[]))
					if (dialogCount++ === 0) dialog.handleInput("\n")
				}),
		)

		const result = await showSubscriptionLoginWithExtensionUI(ctx)
		expect(result, JSON.stringify(vi.mocked(ctx.ui.notify).mock.calls)).toBe(true)

		const expected = retryGuidance
			? "Test Subscription login completed, but its model catalog could not be refreshed. Retry or run /reload."
			: "Test Subscription login completed, but no models are available for your account. Check your subscription or contact your Kimchi administrator."
		expect(ctx.ui.notify).toHaveBeenCalledWith(expected, "warning")
	})
})

describe("createRegionSelector", () => {
	// EU is gated behind --enable-experimental-features; these tests cover the
	// ungated (flag-on) behaviour.
	beforeEach(() => setExperimentalFeaturesEnabled(true))
	afterEach(() => setExperimentalFeaturesEnabled(false))

	function optionsOf(selector: unknown): string[] {
		return (selector as { options: string[] }).options
	}

	it("lists the current region first", () => {
		const us = createRegionSelector({ currentRegion: "us", onSelect: vi.fn(), onBack: vi.fn() })
		expect(optionsOf(us)).toEqual(["United States \u2014 current", "Europe", "Self-hosted"])

		const eu = createRegionSelector({ currentRegion: "eu", onSelect: vi.fn(), onBack: vi.fn() })
		expect(optionsOf(eu)).toEqual(["Europe \u2014 current", "United States", "Self-hosted"])

		const selfHosted = createRegionSelector({ currentRegion: "self-hosted", onSelect: vi.fn(), onBack: vi.fn() })
		expect(optionsOf(selfHosted)).toEqual(["Self-hosted \u2014 current", "United States", "Europe"])
	})

	it("maps the selected option to its region id", () => {
		const onSelect = vi.fn()
		const selector = createRegionSelector({ currentRegion: "us", onSelect, onBack: vi.fn() })
		selector.handleInput("\n")
		expect(onSelect).toHaveBeenCalledWith("us")

		const second = createRegionSelector({ currentRegion: "us", onSelect, onBack: vi.fn() })
		second.handleInput("j")
		second.handleInput("\n")
		expect(onSelect).toHaveBeenCalledWith("eu")
	})

	it("maps options to region ids when the current region is not the first region", () => {
		const onSelect = vi.fn()
		const selector = createRegionSelector({ currentRegion: "eu", onSelect, onBack: vi.fn() })
		selector.handleInput("\n")
		expect(onSelect).toHaveBeenLastCalledWith("eu")

		const second = createRegionSelector({ currentRegion: "eu", onSelect, onBack: vi.fn() })
		second.handleInput("j")
		second.handleInput("\n")
		expect(onSelect).toHaveBeenLastCalledWith("us")
	})

	it("invokes onBack on Esc without selecting", () => {
		const onSelect = vi.fn()
		const onBack = vi.fn()
		const selector = createRegionSelector({ currentRegion: "us", onSelect, onBack })
		selector.handleInput("\x1b")
		expect(onBack).toHaveBeenCalledOnce()
		expect(onSelect).not.toHaveBeenCalled()
	})

	it("hides self-hosted when experimental features are off", () => {
		setExperimentalFeaturesEnabled(false)

		const us = createRegionSelector({ currentRegion: "us", onSelect: vi.fn(), onBack: vi.fn() })
		expect(optionsOf(us)).toEqual(["United States \u2014 current", "Europe"])
	})

	it("lists the configured EU region first when experimental features are off", () => {
		setExperimentalFeaturesEnabled(false)

		const eu = createRegionSelector({ currentRegion: "eu", onSelect: vi.fn(), onBack: vi.fn() })
		expect(optionsOf(eu)).toEqual(["Europe \u2014 current", "United States"])
	})

	it("lists the configured self-hosted region first when experimental features are off", () => {
		setExperimentalFeaturesEnabled(false)

		const selfHosted = createRegionSelector({ currentRegion: "self-hosted", onSelect: vi.fn(), onBack: vi.fn() })
		expect(optionsOf(selfHosted)).toEqual(["Self-hosted \u2014 current", "United States", "Europe"])
	})
})

describe("regionChoiceRequired", () => {
	beforeEach(() => setExperimentalFeaturesEnabled(true))
	afterEach(() => setExperimentalFeaturesEnabled(false))

	it("is true when multiple regions are selectable", () => {
		expect(regionChoiceRequired("us")).toBe(true)
	})

	// EU is no longer experimental-gated, so every configured region has at least
	// one other selectable region (us or eu) and regionChoiceRequired is true
	// regardless of the experimental flag.
	it("is always true because us and eu are always selectable alongside the current region", () => {
		setExperimentalFeaturesEnabled(true)
		expect(regionChoiceRequired("us")).toBe(true)
		expect(regionChoiceRequired("eu")).toBe(true)
		expect(regionChoiceRequired("self-hosted")).toBe(true)

		setExperimentalFeaturesEnabled(false)
		expect(regionChoiceRequired("us")).toBe(true)
		expect(regionChoiceRequired("eu")).toBe(true)
		expect(regionChoiceRequired("self-hosted")).toBe(true)
	})
})

describe("orderedLoginRegions", () => {
	beforeEach(() => setExperimentalFeaturesEnabled(true))
	afterEach(() => setExperimentalFeaturesEnabled(false))

	it("lists the current region first, then the remaining selectable regions", () => {
		expect(orderedLoginRegions("us").map((region) => region.id)).toEqual(["us", "eu", "self-hosted"])
		expect(orderedLoginRegions("eu").map((region) => region.id)).toEqual(["eu", "us", "self-hosted"])
		expect(orderedLoginRegions("self-hosted").map((region) => region.id)).toEqual(["self-hosted", "us", "eu"])
	})

	it("honours a restricted candidate list (SSO login limits to OAuth-tenant regions)", () => {
		expect(orderedLoginRegions("eu", [REGIONS.us]).map((region) => region.id)).toEqual(["eu", "us"])
	})

	it("lists us and eu when experimental features are off (self-hosted is hidden)", () => {
		setExperimentalFeaturesEnabled(false)
		expect(orderedLoginRegions("us").map((region) => region.id)).toEqual(["us", "eu"])
	})
})

describe("loginMethodChoices", () => {
	it("lists SSO first when available, then account and API key, subscription last", () => {
		expect(loginMethodChoices({ ssoAvailable: true, includeApiKey: true, includeSubscription: true })).toEqual([
			{ id: "sso", label: KIMCHI_SSO_LABEL },
			{ id: "account", label: KIMCHI_ACCOUNT_LABEL },
			{ id: "api-key", label: KIMCHI_API_KEY_LABEL },
			{ id: "subscription", label: SUBSCRIPTION_LABEL },
		])
	})

	it("omits SSO when the region has no OAuth tenant", () => {
		expect(
			loginMethodChoices({ ssoAvailable: false, includeApiKey: true, includeSubscription: true }).map(
				(choice) => choice.id,
			),
		).toEqual(["account", "api-key", "subscription"])
	})

	it("omits the subscription for the CLI menu", () => {
		expect(loginMethodChoices({ ssoAvailable: true, includeApiKey: true }).map((choice) => choice.id)).toEqual([
			"sso",
			"account",
			"api-key",
		])
	})

	it("omits the API key entry when the surface has no handler", () => {
		expect(loginMethodChoices({ ssoAvailable: false, includeApiKey: false }).map((choice) => choice.id)).toEqual([
			"account",
		])
	})
})

describe("promptSelfHostedEndpoints", () => {
	const discoveredEndpoints = {
		api: "https://kimchi.example.com",
		console: "https://kimchi.example.com",
		llm: "https://llm.example.com",
	}

	it("normalizes a valid console URL and returns the discovered endpoints", async () => {
		const { promptSelfHostedEndpoints } = await import("./flow.js")
		const prompt = vi.fn().mockResolvedValueOnce(" https://kimchi.example.com/ ")
		const notifyError = vi.fn()
		const notifyStatus = vi.fn()
		const discoverEndpoints = vi.fn().mockResolvedValue({ status: "discovered", endpoints: discoveredEndpoints })

		const endpoints = await promptSelfHostedEndpoints({ prompt, notifyError, notifyStatus, discoverEndpoints })

		expect(endpoints).toEqual(discoveredEndpoints)
		expect(prompt).toHaveBeenCalledWith("Self-hosted Kimchi console URL:", "https://your-kimchi-host.example.com")
		expect(notifyError).not.toHaveBeenCalled()
		expect(discoverEndpoints).toHaveBeenCalledWith("https://kimchi.example.com")
		expect(notifyStatus).toHaveBeenCalledWith("Checking https://kimchi.example.com/env/endpoints.json…")
		expect(notifyStatus).toHaveBeenCalledWith(
			expect.stringContaining(
				"Discovered endpoints — API https://kimchi.example.com, LLM gateway https://llm.example.com.",
			),
		)
	})

	it("offers the stored URL as the Enter default and discovers against it", async () => {
		const { promptSelfHostedEndpoints } = await import("./flow.js")
		const prompt = vi.fn().mockResolvedValueOnce("")
		const discoverEndpoints = vi.fn().mockResolvedValue({ status: "discovered", endpoints: discoveredEndpoints })

		const endpoints = await promptSelfHostedEndpoints({
			prompt,
			notifyError: vi.fn(),
			storedUrl: "https://stored.example.com",
			discoverEndpoints,
		})

		expect(endpoints).toEqual(discoveredEndpoints)
		expect(prompt).toHaveBeenCalledWith("Self-hosted console URL (press Enter to use https://stored.example.com):", "")
		expect(discoverEndpoints).toHaveBeenCalledWith("https://stored.example.com")
	})

	it("errors and re-prompts when the install does not serve the discovery document", async () => {
		const { promptSelfHostedEndpoints } = await import("./flow.js")
		const prompt = vi
			.fn()
			.mockResolvedValueOnce("https://kimchi.example.com")
			.mockResolvedValueOnce("https://kimchi.example.com")
		const notifyError = vi.fn()
		const discoverEndpoints = vi
			.fn()
			.mockResolvedValueOnce({ status: "unavailable", cause: "not-found", reason: "no discovery document (HTTP 404)" })
			.mockResolvedValueOnce({
				status: "discovered",
				endpoints: {
					api: "https://kimchi.example.com/api",
					console: "https://kimchi.example.com",
					llm: "https://kimchi.example.com/llm",
				},
			})

		const endpoints = await promptSelfHostedEndpoints({ prompt, notifyError, discoverEndpoints })

		// A missing document is an error, not a fallback — nothing is derived
		// from the entered URL; the user retries or Escs out.
		expect(notifyError).toHaveBeenCalledWith(
			"Endpoint discovery failed: no discovery document (HTTP 404). A self-hosted install must serve /env/endpoints.json.",
		)
		expect(prompt).toHaveBeenCalledTimes(2)
		expect(endpoints).toEqual({
			api: "https://kimchi.example.com/api",
			console: "https://kimchi.example.com",
			llm: "https://kimchi.example.com/llm",
		})
	})

	it("errors and re-prompts when the document is incomplete or unreachable", async () => {
		const { promptSelfHostedEndpoints } = await import("./flow.js")
		const prompt = vi.fn().mockResolvedValueOnce("https://unreachable.example.com").mockResolvedValueOnce(undefined)
		const notifyError = vi.fn()
		const discoverEndpoints = vi.fn().mockResolvedValueOnce({
			status: "unavailable",
			cause: "incomplete",
			reason: "the document is missing the llm key",
		})

		const result = await promptSelfHostedEndpoints({ prompt, notifyError, discoverEndpoints })

		expect(notifyError).toHaveBeenCalledWith(expect.stringContaining("the document is missing the llm key"))
		// Esc on the re-prompt backs out with undefined.
		expect(result).toBeUndefined()
	})

	it("re-prompts on invalid input until it parses", async () => {
		const { promptSelfHostedEndpoints } = await import("./flow.js")
		const prompt = vi.fn().mockResolvedValueOnce("not a url").mockResolvedValueOnce("https://kimchi.example.com")
		const notifyError = vi.fn()
		const discoverEndpoints = vi.fn().mockResolvedValue({ status: "discovered", endpoints: discoveredEndpoints })

		const endpoints = await promptSelfHostedEndpoints({ prompt, notifyError, discoverEndpoints })

		expect(endpoints).toEqual(discoveredEndpoints)
		expect(prompt).toHaveBeenCalledTimes(2)
		expect(notifyError).toHaveBeenCalledWith(
			'Invalid console URL "not a url" (expected an http(s) URL, e.g. https://kimchi.example.com)',
		)
	})

	it("re-prompts when no stored URL exists and the input is blank", async () => {
		const { promptSelfHostedEndpoints } = await import("./flow.js")
		const prompt = vi.fn().mockResolvedValueOnce("").mockResolvedValueOnce("https://kimchi.example.com")
		const notifyError = vi.fn()
		const discoverEndpoints = vi.fn().mockResolvedValue({ status: "discovered", endpoints: discoveredEndpoints })

		const endpoints = await promptSelfHostedEndpoints({ prompt, notifyError, discoverEndpoints })

		expect(endpoints).toEqual(discoveredEndpoints)
		expect(notifyError).toHaveBeenCalledWith(
			"A console URL is required for the self-hosted region, e.g. https://kimchi.example.com",
		)
	})

	it("returns undefined on Esc (cancel)", async () => {
		const { promptSelfHostedEndpoints } = await import("./flow.js")
		const prompt = vi.fn().mockResolvedValueOnce(undefined)

		const endpoints = await promptSelfHostedEndpoints({ prompt, notifyError: vi.fn() })

		expect(endpoints).toBeUndefined()
	})
})

describe("SwappableAuthComponent", () => {
	// Regression for https://github.com/getkimchi/kimchi/issues/616: the subscription
	// (GitHub Copilot) login path hosts a LoginDialogComponent inside SwappableAuthComponent.
	// Typing any non-Escape character forwards the byte to the hosted LoginDialogComponent,
	// whose handleInput dereferences `this.input`. If the forward drops the `this` binding,
	// that runs with `this === undefined` and crashes.
	it("forwards a typed character to the real login dialog without crashing", () => {
		const tui = createTui()
		const host = new SwappableAuthComponent(tui)
		const dialog = new LoginDialogComponent(tui, "github-copilot", () => {}, "GitHub Copilot")
		host.set(dialog)

		expect(() => host.handleInput("a")).not.toThrow()
	})

	// Pinpoints the root cause directly: the hosted component must be invoked as a method so
	// `this` stays bound to it. Fails loudly if the forward ever regresses to a detached bare call.
	it("invokes the hosted component with `this` bound to that component", () => {
		const tui = createTui()
		const host = new SwappableAuthComponent(tui)
		let receivedThis: unknown
		const child = {
			handleInput(this: unknown): void {
				receivedThis = this
			},
		}
		host.set(child)

		host.handleInput("a")

		expect(receivedThis).toBe(child)
	})
})
