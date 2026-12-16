import type { CDPSession, Page } from "playwright"
import { describe, expect, it, vi } from "vitest"
import { installHTTPSDowngradeGuard } from "./https-downgrade-guard.js"

interface PausedEvent {
	requestId: string
	request: { url: string }
	frameId: string
	resourceType: string
	redirectedRequestId?: string
	networkId?: string
	responseStatusCode?: number
	responseErrorReason?: string
	responseHeaders?: Array<{ name: string; value: string }>
}

interface FrameEvent {
	frame: { id: string; url: string; parentId?: string }
}

type MockEvent =
	| PausedEvent
	| FrameEvent
	| { frameId: string }
	| { frameId: string; parentFrameId: string }
	| { requestId: string; authChallenge?: { source?: "Server" | "Proxy" } }
	| { requestId: string; dataLength: number }
type Listener = (event: MockEvent) => void

const MAIN_FRAME = "main-frame"
const MAX_BYTES = 1024

function mockPage(initialFrameURL = "about:blank") {
	const listeners = new Map<string, Set<Listener>>()
	const send = vi.fn(async (method: string) => {
		if (method === "Page.getFrameTree") {
			return { frameTree: { frame: { id: MAIN_FRAME, url: initialFrameURL } } }
		}
		return {}
	})
	const session = {
		on: vi.fn((event: string, listener: Listener) => {
			const eventListeners = listeners.get(event) ?? new Set<Listener>()
			eventListeners.add(listener)
			listeners.set(event, eventListeners)
			return session
		}),
		off: vi.fn((event: string, listener: Listener) => {
			listeners.get(event)?.delete(listener)
			return session
		}),
		send,
		detach: vi.fn(async () => {}),
	}
	const newCDPSession = vi.fn(async () => session as unknown as CDPSession)
	const page = { context: () => ({ newCDPSession }) } as unknown as Page

	return {
		page,
		session,
		newCDPSession,
		emit(event: string, payload: MockEvent) {
			for (const listener of listeners.get(event) ?? []) listener(payload)
		},
		paused(overrides: Partial<PausedEvent> = {}): PausedEvent {
			return {
				requestId: "fetch-1",
				request: { url: "https://public.example/" },
				frameId: MAIN_FRAME,
				resourceType: "Document",
				networkId: "network-default",
				...overrides,
			}
		},
		commands(method: string) {
			return send.mock.calls.filter(([called]) => called === method)
		},
		listenerCount() {
			return [...listeners.values()].reduce((count, eventListeners) => count + eventListeners.size, 0)
		},
	}
}

async function installedGuard(initialURL = "https://public.example/start") {
	const mock = mockPage()
	const guard = await installHTTPSDowngradeGuard(mock.page, initialURL, undefined, MAX_BYTES)
	return { mock, guard }
}

describe("HTTPS downgrade guard redirect provenance", () => {
	it("fails a direct HTTPS to HTTP main redirect and records it independently of Chromium error text", async () => {
		const { mock, guard } = await installedGuard()

		mock.emit("Fetch.requestPaused", mock.paused({ requestId: "fetch-secure" }))
		mock.emit(
			"Fetch.requestPaused",
			mock.paused({
				requestId: "fetch-plain",
				request: { url: "http://public.example/plain" },
				redirectedRequestId: "fetch-secure",
				networkId: "network-must-not-be-used",
			}),
		)

		expect(mock.commands("Fetch.continueRequest")).toEqual([["Fetch.continueRequest", { requestId: "fetch-secure" }]])
		expect(mock.commands("Fetch.failRequest")).toEqual([
			["Fetch.failRequest", { requestId: "fetch-plain", errorReason: "BlockedByClient" }],
		])
		expect(guard.mainNavigationDowngrade()).toEqual({
			fromURL: "https://public.example/",
			toURL: "http://public.example/plain",
			unverifiedPredecessor: undefined,
		})
	})

	it("retains every predecessor through an HTTP to HTTPS to HTTPS to HTTP redirect chain", async () => {
		const { mock, guard } = await installedGuard("http://public.example/start")
		const hops = [
			{ requestId: "fetch-http", url: "http://public.example/start", redirectedRequestId: undefined },
			{ requestId: "fetch-one", url: "https://public.example/one", redirectedRequestId: "fetch-http" },
			{ requestId: "fetch-two", url: "https://public.example/two", redirectedRequestId: "fetch-one" },
			{ requestId: "fetch-sink", url: "http://public.example/sink", redirectedRequestId: "fetch-two" },
		]

		for (const hop of hops) {
			mock.emit(
				"Fetch.requestPaused",
				mock.paused({
					requestId: hop.requestId,
					request: { url: hop.url },
					redirectedRequestId: hop.redirectedRequestId,
				}),
			)
		}

		expect(mock.commands("Fetch.continueRequest")).toHaveLength(3)
		expect(mock.commands("Fetch.failRequest")).toEqual([
			["Fetch.failRequest", { requestId: "fetch-sink", errorReason: "BlockedByClient" }],
		])
		expect(guard.mainNavigationDowngrade()).toMatchObject({
			fromURL: "https://public.example/two",
			toURL: "http://public.example/sink",
		})
	})

	it("fails closed for an HTTP redirect whose Fetch predecessor was not retained", async () => {
		const { mock, guard } = await installedGuard()

		mock.emit(
			"Fetch.requestPaused",
			mock.paused({
				requestId: "fetch-orphan",
				request: { url: "http://public.example/sink" },
				redirectedRequestId: "missing-fetch-predecessor",
			}),
		)

		expect(mock.commands("Fetch.continueRequest")).toEqual([])
		expect(mock.commands("Fetch.failRequest")).toHaveLength(1)
		expect(guard.mainNavigationDowngrade()).toMatchObject({
			toURL: "http://public.example/sink",
			unverifiedPredecessor: true,
		})
	})

	it("allows HTTPS to HTTPS redirects and an explicit initial HTTP navigation", async () => {
		const secure = await installedGuard()
		secure.mock.emit("Fetch.requestPaused", secure.mock.paused({ requestId: "secure-one" }))
		secure.mock.emit(
			"Fetch.requestPaused",
			secure.mock.paused({
				requestId: "secure-two",
				request: { url: "https://public.example/two" },
				redirectedRequestId: "secure-one",
			}),
		)

		const plain = await installedGuard("http://public.example/start")
		plain.mock.emit(
			"Fetch.requestPaused",
			plain.mock.paused({ requestId: "initial-http", request: { url: "http://public.example/start" } }),
		)

		expect(secure.mock.commands("Fetch.continueRequest")).toHaveLength(2)
		expect(secure.mock.commands("Fetch.failRequest")).toEqual([])
		expect(secure.guard.mainNavigationDowngrade()).toBeUndefined()
		expect(plain.mock.commands("Fetch.continueRequest")).toEqual([
			["Fetch.continueRequest", { requestId: "initial-http" }],
		])
		expect(plain.mock.commands("Fetch.failRequest")).toEqual([])
	})
})

describe("HTTPS downgrade guard frame sources", () => {
	it("blocks a direct main-frame script navigation from the last committed HTTPS frame", async () => {
		const { mock, guard } = await installedGuard()
		mock.emit("Page.frameNavigated", { frame: { id: MAIN_FRAME, url: "https://public.example/rendered" } })

		mock.emit(
			"Fetch.requestPaused",
			mock.paused({ requestId: "script-navigation", request: { url: "http://public.example/next" } }),
		)

		expect(mock.commands("Fetch.failRequest")).toHaveLength(1)
		expect(guard.mainNavigationDowngrade()).toMatchObject({ fromURL: "https://public.example/rendered" })
	})

	it.each([
		"about:blank",
		"blob:https://public.example/document",
		"data:text/html,opaque",
	])("preserves HTTPS provenance across a non-HTTP frame commit (%s)", async (nonHTTPURL) => {
		const { mock, guard } = await installedGuard()
		mock.emit("Page.frameNavigated", { frame: { id: MAIN_FRAME, url: "https://public.example/rendered" } })
		mock.emit("Page.frameNavigated", { frame: { id: MAIN_FRAME, url: nonHTTPURL } })

		mock.emit(
			"Fetch.requestPaused",
			mock.paused({ requestId: "after-non-http", request: { url: "http://public.example/sink" } }),
		)

		expect(mock.commands("Fetch.failRequest")).toEqual([
			["Fetch.failRequest", { requestId: "after-non-http", errorReason: "BlockedByClient" }],
		])
		expect(mock.commands("Fetch.continueRequest")).toEqual([])
		expect(guard.mainNavigationDowngrade()).toEqual({
			fromURL: "https://public.example/rendered",
			toURL: "http://public.example/sink",
			unverifiedPredecessor: undefined,
		})
	})

	it("rejects an HTTPS redirect response before an HTTP subresource target request exists", async () => {
		const { mock, guard } = await installedGuard()

		mock.emit(
			"Fetch.requestPaused",
			mock.paused({
				requestId: "image-response",
				resourceType: "Image",
				responseStatusCode: 302,
				responseHeaders: [{ name: "Location", value: "http://cdn.example/pixel" }],
			}),
		)

		expect(mock.commands("Fetch.failRequest")).toEqual([
			["Fetch.failRequest", { requestId: "image-response", errorReason: "BlockedByClient" }],
		])
		expect(mock.commands("Fetch.continueRequest")).toEqual([])
		expect(guard.mainNavigationDowngrade()).toBeUndefined()
	})

	it("blocks an HTTPS subresource redirect without recording a main-navigation failure", async () => {
		const { mock, guard } = await installedGuard()
		mock.emit("Page.frameNavigated", { frame: { id: MAIN_FRAME, url: "https://public.example/rendered" } })
		mock.emit(
			"Fetch.requestPaused",
			mock.paused({ requestId: "image-secure", resourceType: "Image", request: { url: "https://cdn.example/a" } }),
		)
		mock.emit(
			"Fetch.requestPaused",
			mock.paused({
				requestId: "image-plain",
				resourceType: "Image",
				request: { url: "http://cdn.example/a" },
				redirectedRequestId: "image-secure",
			}),
		)

		expect(mock.commands("Fetch.failRequest")).toEqual([
			["Fetch.failRequest", { requestId: "image-plain", errorReason: "BlockedByClient" }],
		])
		expect(guard.mainNavigationDowngrade()).toBeUndefined()
	})

	it("uses an attached frame's HTTPS parent for its first subresource and cleans up on detach", async () => {
		const { mock, guard } = await installedGuard()
		mock.emit("Page.frameAttached", { frameId: "child", parentFrameId: MAIN_FRAME })
		mock.emit("Page.frameNavigated", { frame: { id: MAIN_FRAME, url: "https://public.example/" } })

		mock.emit(
			"Fetch.requestPaused",
			mock.paused({
				requestId: "child-image",
				frameId: "child",
				resourceType: "Image",
				request: { url: "http://cdn.example/pixel" },
			}),
		)
		expect(mock.commands("Fetch.failRequest")).toHaveLength(1)
		expect(guard.mainNavigationDowngrade()).toBeUndefined()

		mock.emit("Page.frameDetached", { frameId: "child" })
		mock.emit("Page.frameNavigated", { frame: { id: MAIN_FRAME, url: "http://public.example/" } })
		mock.emit("Page.frameAttached", { frameId: "child", parentFrameId: MAIN_FRAME })
		mock.emit(
			"Fetch.requestPaused",
			mock.paused({
				requestId: "new-child-image",
				frameId: "child",
				resourceType: "Image",
				request: { url: "http://cdn.example/pixel" },
			}),
		)
		expect(mock.commands("Fetch.continueRequest")).toEqual([
			["Fetch.continueRequest", { requestId: "new-child-image" }],
		])
	})

	it("continues authentication challenges with Chromium's default credentials behavior", async () => {
		const { mock } = await installedGuard()

		mock.emit("Fetch.authRequired", { requestId: "proxy-auth" })
		mock.emit("Fetch.authRequired", { requestId: "server-auth", authChallenge: { source: "Server" } })

		expect(mock.commands("Fetch.continueWithAuth")).toEqual([
			["Fetch.continueWithAuth", { requestId: "proxy-auth", authChallengeResponse: { response: "Default" } }],
			["Fetch.continueWithAuth", { requestId: "server-auth", authChallengeResponse: { response: "Default" } }],
		])
	})

	it("provides credentials only to Proxy challenges and cancels a repeated challenge", async () => {
		const mock = mockPage()
		await installHTTPSDowngradeGuard(
			mock.page,
			"https://public.example/",
			{
				username: "page-user",
				password: "page-password",
			},
			MAX_BYTES,
		)
		const challenge = { requestId: "proxy-auth", authChallenge: { source: "Proxy" as const } }

		mock.emit("Fetch.authRequired", challenge)
		mock.emit("Fetch.authRequired", challenge)

		expect(mock.commands("Fetch.continueWithAuth")).toEqual([
			[
				"Fetch.continueWithAuth",
				{
					requestId: "proxy-auth",
					authChallengeResponse: {
						response: "ProvideCredentials",
						username: "page-user",
						password: "page-password",
					},
				},
			],
			["Fetch.continueWithAuth", { requestId: "proxy-auth", authChallengeResponse: { response: "CancelAuth" } }],
		])
	})

	it("continues every unrelated paused request exactly once", async () => {
		const { mock } = await installedGuard()
		const events = [
			mock.paused({ requestId: "font", resourceType: "Font", request: { url: "https://cdn.example/font" } }),
			mock.paused({ requestId: "data", resourceType: "Other", request: { url: "data:text/plain,hello" } }),
			mock.paused({ requestId: "upgrade", request: { url: "https://public.example/next" } }),
		]

		for (const event of events) mock.emit("Fetch.requestPaused", event)

		expect(mock.commands("Fetch.continueRequest")).toEqual(
			events.map((event) => ["Fetch.continueRequest", { requestId: event.requestId }]),
		)
		expect(mock.commands("Fetch.failRequest")).toEqual([])
	})
})

describe("main-document decoded response limits", () => {
	it("fails an oversized declared main-document length at response headers without continuing it", async () => {
		const { mock, guard } = await installedGuard()

		mock.emit(
			"Fetch.requestPaused",
			mock.paused({
				requestId: "large-declared",
				networkId: "network-large",
				responseStatusCode: 200,
				responseHeaders: [{ name: "Content-Length", value: String(MAX_BYTES + 1) }],
			}),
		)

		expect(guard.mainResponseTooLarge()).toBe(true)
		expect(mock.commands("Fetch.failRequest")).toEqual([
			["Fetch.failRequest", { requestId: "large-declared", errorReason: "BlockedByClient" }],
		])
		expect(mock.commands("Fetch.continueRequest")).toEqual([])
		expect(mock.commands("Page.stopLoading")).toEqual([])
	})

	it("continues a response declared exactly at the cap and ignores malformed lengths", async () => {
		const { mock, guard } = await installedGuard()
		for (const [requestId, value] of [
			["at-cap", String(MAX_BYTES)],
			["malformed", "not-a-number"],
			["infinite", "Infinity"],
		]) {
			mock.emit(
				"Fetch.requestPaused",
				mock.paused({
					requestId,
					responseStatusCode: 200,
					responseHeaders: [{ name: "content-length", value }],
				}),
			)
		}

		expect(guard.mainResponseTooLarge()).toBe(false)
		expect(mock.commands("Fetch.continueRequest")).toHaveLength(3)
		expect(mock.commands("Fetch.failRequest")).toEqual([])
	})

	it("does not apply the main-document declared-length cap to redirects, frames, or subresources", async () => {
		const { mock, guard } = await installedGuard()
		const events = [
			mock.paused({
				requestId: "redirect",
				responseStatusCode: 302,
				responseHeaders: [
					{ name: "Content-Length", value: String(MAX_BYTES + 1) },
					{ name: "Location", value: "https://public.example/next" },
				],
			}),
			mock.paused({
				requestId: "frame",
				frameId: "child-frame",
				responseStatusCode: 200,
				responseHeaders: [{ name: "Content-Length", value: String(MAX_BYTES + 1) }],
			}),
			mock.paused({
				requestId: "script",
				resourceType: "Script",
				responseStatusCode: 200,
				responseHeaders: [{ name: "Content-Length", value: String(MAX_BYTES + 1) }],
			}),
		]
		for (const event of events) mock.emit("Fetch.requestPaused", event)

		expect(guard.mainResponseTooLarge()).toBe(false)
		expect(mock.commands("Fetch.continueRequest")).toHaveLength(3)
		expect(mock.commands("Fetch.failRequest")).toEqual([])
	})

	it("rejects an oversized declared length on a redirect status without a Location header", async () => {
		const { mock, guard } = await installedGuard()

		for (const [requestId, headers] of [
			["no-location", [{ name: "Content-Length", value: String(MAX_BYTES + 1) }]],
			[
				"blank-location",
				[
					{ name: "Content-Length", value: String(MAX_BYTES + 1) },
					{ name: "Location", value: "  " },
				],
			],
		] as const) {
			mock.emit(
				"Fetch.requestPaused",
				mock.paused({
					requestId,
					networkId: `network-${requestId}`,
					responseStatusCode: 302,
					responseHeaders: [...headers],
				}),
			)
			expect(guard.mainResponseTooLarge()).toBe(true)
		}

		expect(mock.commands("Fetch.failRequest")[0]).toEqual([
			"Fetch.failRequest",
			{ requestId: "no-location", errorReason: "BlockedByClient" },
		])
		expect(mock.commands("Fetch.continueRequest")).toEqual([])
	})

	it("counts body bytes of a redirect status without a Location header as the final document", async () => {
		const { mock, guard } = await installedGuard()
		mock.emit("Fetch.requestPaused", mock.paused({ requestId: "fetch-main", networkId: "network-main" }))
		mock.emit(
			"Fetch.requestPaused",
			mock.paused({ requestId: "fetch-main", networkId: "network-main", responseStatusCode: 302 }),
		)
		expect(mock.commands("Fetch.continueRequest")).toHaveLength(2)

		mock.emit("Network.dataReceived", { requestId: "network-main", dataLength: MAX_BYTES })
		expect(guard.mainResponseTooLarge()).toBe(false)
		mock.emit("Network.dataReceived", { requestId: "network-main", dataLength: 1 })

		expect(guard.mainResponseTooLarge()).toBe(true)
		expect(mock.commands("Page.stopLoading")).toEqual([["Page.stopLoading"]])
	})

	it("rejects an oversized declared length on a redirect status with an unparseable or non-http(s) Location", async () => {
		for (const [index, value] of ["http://[::1", "ftp://public.example/file", "javascript:void(0)"].entries()) {
			const { mock, guard } = await installedGuard()
			mock.emit(
				"Fetch.requestPaused",
				mock.paused({
					requestId: `bad-location-${index}`,
					networkId: `network-${index}`,
					responseStatusCode: 302,
					responseHeaders: [
						{ name: "Content-Length", value: String(MAX_BYTES + 1) },
						{ name: "Location", value },
					],
				}),
			)

			expect(guard.mainResponseTooLarge()).toBe(true)
			expect(mock.commands("Fetch.failRequest")).toEqual([
				["Fetch.failRequest", { requestId: `bad-location-${index}`, errorReason: "BlockedByClient" }],
			])
			expect(mock.commands("Fetch.continueRequest")).toEqual([])
		}
	})

	it("counts body bytes of a redirect status with a malformed Location as the final document", async () => {
		const { mock, guard } = await installedGuard()
		mock.emit("Fetch.requestPaused", mock.paused({ requestId: "fetch-main", networkId: "network-main" }))
		mock.emit(
			"Fetch.requestPaused",
			mock.paused({
				requestId: "fetch-main",
				networkId: "network-main",
				responseStatusCode: 302,
				responseHeaders: [{ name: "Location", value: "http://[::1" }],
			}),
		)
		expect(mock.commands("Fetch.continueRequest")).toHaveLength(2)

		mock.emit("Network.dataReceived", { requestId: "network-main", dataLength: MAX_BYTES })
		expect(guard.mainResponseTooLarge()).toBe(false)
		mock.emit("Network.dataReceived", { requestId: "network-main", dataLength: 1 })

		expect(guard.mainResponseTooLarge()).toBe(true)
		expect(mock.commands("Page.stopLoading")).toEqual([["Page.stopLoading"]])
	})

	it("treats a valid relative Location as a followed redirect whose body is not counted", async () => {
		const { mock, guard } = await installedGuard()
		mock.emit("Fetch.requestPaused", mock.paused({ requestId: "fetch-main", networkId: "network-main" }))
		mock.emit(
			"Fetch.requestPaused",
			mock.paused({
				requestId: "fetch-main",
				networkId: "network-main",
				responseStatusCode: 302,
				responseHeaders: [
					{ name: "Content-Length", value: String(MAX_BYTES + 1) },
					{ name: "Location", value: "/next" },
				],
			}),
		)
		mock.emit("Network.dataReceived", { requestId: "network-main", dataLength: MAX_BYTES + 1 })

		expect(guard.mainResponseTooLarge()).toBe(false)
		expect(mock.commands("Fetch.failRequest")).toEqual([])
		expect(mock.commands("Page.stopLoading")).toEqual([])
	})

	it("still excludes the body and declared length of a real redirect with a Location header", async () => {
		const { mock, guard } = await installedGuard()
		mock.emit("Fetch.requestPaused", mock.paused({ requestId: "fetch-main", networkId: "network-main" }))
		mock.emit(
			"Fetch.requestPaused",
			mock.paused({
				requestId: "fetch-main",
				networkId: "network-main",
				responseStatusCode: 302,
				responseHeaders: [
					{ name: "Content-Length", value: String(MAX_BYTES + 1) },
					{ name: "Location", value: "https://public.example/next" },
				],
			}),
		)
		mock.emit("Network.dataReceived", { requestId: "network-main", dataLength: MAX_BYTES + 1 })

		expect(guard.mainResponseTooLarge()).toBe(false)
		expect(mock.commands("Fetch.failRequest")).toEqual([])
		expect(mock.commands("Page.stopLoading")).toEqual([])
	})

	it("keeps the chain Network ID when a redirected main request omits its own", async () => {
		const { mock, guard } = await installedGuard()
		mock.emit("Fetch.requestPaused", mock.paused({ requestId: "fetch-one", networkId: "network-chain" }))
		mock.emit(
			"Fetch.requestPaused",
			mock.paused({
				requestId: "fetch-two",
				networkId: undefined,
				redirectedRequestId: "fetch-one",
			}),
		)

		expect(mock.commands("Fetch.failRequest")).toEqual([])
		expect(mock.commands("Fetch.continueRequest")).toHaveLength(2)

		mock.emit("Network.dataReceived", { requestId: "network-chain", dataLength: MAX_BYTES })
		expect(guard.mainResponseTooLarge()).toBe(false)
		mock.emit("Network.dataReceived", { requestId: "network-chain", dataLength: 1 })
		expect(guard.mainResponseTooLarge()).toBe(true)
	})

	it("sums decoded dataLength, records overflow before stopping, and stops only once", async () => {
		const { mock, guard } = await installedGuard()
		mock.emit("Fetch.requestPaused", mock.paused({ requestId: "fetch-main", networkId: "network-main" }))

		mock.emit("Network.dataReceived", { requestId: "other-request", dataLength: MAX_BYTES * 2 })
		mock.emit("Network.dataReceived", { requestId: "network-main", dataLength: MAX_BYTES - 10 })
		expect(guard.mainResponseTooLarge()).toBe(false)
		expect(mock.commands("Page.stopLoading")).toEqual([])

		mock.emit("Network.dataReceived", { requestId: "network-main", dataLength: 11 })
		expect(guard.mainResponseTooLarge()).toBe(true)
		expect(mock.commands("Page.stopLoading")).toEqual([["Page.stopLoading"]])
		mock.emit("Network.dataReceived", { requestId: "network-main", dataLength: MAX_BYTES })
		expect(mock.commands("Page.stopLoading")).toHaveLength(1)
	})

	it("allows exactly the cap in decoded chunks", async () => {
		const { mock, guard } = await installedGuard()
		mock.emit("Fetch.requestPaused", mock.paused({ requestId: "fetch-main", networkId: "network-main" }))
		mock.emit("Network.dataReceived", { requestId: "network-main", dataLength: MAX_BYTES / 2 })
		mock.emit("Network.dataReceived", { requestId: "network-main", dataLength: MAX_BYTES / 2 })

		expect(guard.mainResponseTooLarge()).toBe(false)
		expect(mock.commands("Page.stopLoading")).toEqual([])
	})

	it("resets the decoded budget for each new main navigation but not for frames or subresources", async () => {
		const { mock, guard } = await installedGuard()
		mock.emit("Fetch.requestPaused", mock.paused({ requestId: "one", networkId: "network-one" }))
		mock.emit("Network.dataReceived", { requestId: "network-one", dataLength: MAX_BYTES - 1 })
		mock.emit("Fetch.requestPaused", mock.paused({ requestId: "two", networkId: "network-two" }))
		mock.emit(
			"Fetch.requestPaused",
			mock.paused({ requestId: "child", frameId: "child-frame", networkId: "network-child" }),
		)
		mock.emit(
			"Fetch.requestPaused",
			mock.paused({ requestId: "script", resourceType: "Script", networkId: "network-script" }),
		)
		mock.emit("Network.dataReceived", { requestId: "network-child", dataLength: MAX_BYTES + 1 })
		mock.emit("Network.dataReceived", { requestId: "network-script", dataLength: MAX_BYTES + 1 })
		mock.emit("Network.dataReceived", { requestId: "network-two", dataLength: MAX_BYTES - 1 })

		expect(guard.mainResponseTooLarge()).toBe(false)
		mock.emit("Network.dataReceived", { requestId: "network-two", dataLength: 2 })
		expect(guard.mainResponseTooLarge()).toBe(true)
	})

	it("keeps counting a streaming document after a later main navigation is paused but never commits", async () => {
		const { mock, guard } = await installedGuard()
		mock.emit("Fetch.requestPaused", mock.paused({ requestId: "one", networkId: "network-one" }))
		mock.emit("Network.dataReceived", { requestId: "network-one", dataLength: MAX_BYTES - 1 })
		// A 204 or a download: this request is paused and then produces no document.
		mock.emit(
			"Fetch.requestPaused",
			mock.paused({
				requestId: "nocontent",
				networkId: "network-nocontent",
				request: { url: "https://public.example/x" },
			}),
		)
		expect(guard.mainResponseTooLarge()).toBe(false)

		mock.emit("Network.dataReceived", { requestId: "network-one", dataLength: 2 })
		expect(guard.mainResponseTooLarge()).toBe(true)
		expect(mock.commands("Page.stopLoading")).toHaveLength(1)
	})

	it("does not clear the counted document when a later main navigation without a Network ID is failed", async () => {
		const { mock, guard } = await installedGuard()
		mock.emit("Fetch.requestPaused", mock.paused({ requestId: "one", networkId: "network-one" }))
		mock.emit("Network.dataReceived", { requestId: "network-one", dataLength: MAX_BYTES - 1 })
		mock.emit("Fetch.requestPaused", mock.paused({ requestId: "download", networkId: undefined }))
		expect(mock.commands("Fetch.failRequest")).toEqual([
			["Fetch.failRequest", { requestId: "download", errorReason: "BlockedByClient" }],
		])

		mock.emit("Network.dataReceived", { requestId: "network-one", dataLength: 2 })
		expect(guard.mainResponseTooLarge()).toBe(true)
	})

	it("budgets each main navigation separately, so a second one is capped too", async () => {
		const { mock, guard } = await installedGuard()
		mock.emit("Fetch.requestPaused", mock.paused({ requestId: "one", networkId: "network-one" }))
		mock.emit("Fetch.requestPaused", mock.paused({ requestId: "two", networkId: "network-two" }))
		mock.emit("Network.dataReceived", { requestId: "network-one", dataLength: MAX_BYTES })
		mock.emit("Network.dataReceived", { requestId: "network-two", dataLength: MAX_BYTES })
		expect(guard.mainResponseTooLarge()).toBe(false)

		mock.emit("Network.dataReceived", { requestId: "network-two", dataLength: 1 })
		expect(guard.mainResponseTooLarge()).toBe(true)
	})

	it("fails a main navigation closed when Fetch omits its Network ID, so the cap cannot be skipped", async () => {
		const { mock, guard } = await installedGuard()
		mock.emit("Fetch.requestPaused", mock.paused({ requestId: "no-network-id", networkId: undefined }))

		expect(mock.commands("Fetch.failRequest")).toEqual([
			["Fetch.failRequest", { requestId: "no-network-id", errorReason: "BlockedByClient" }],
		])
		expect(mock.commands("Fetch.continueRequest")).toEqual([])
		expect(guard.mainNavigationDowngrade()).toBeUndefined()
	})

	it("does not require a Network ID for subresources", async () => {
		const { mock } = await installedGuard()
		mock.emit("Fetch.requestPaused", mock.paused({ requestId: "script", resourceType: "Script", networkId: undefined }))

		expect(mock.commands("Fetch.continueRequest")).toEqual([["Fetch.continueRequest", { requestId: "script" }]])
		expect(mock.commands("Fetch.failRequest")).toEqual([])
	})

	it("keeps one Network ID through redirects while excluding redirect bodies from the next budget", async () => {
		const { mock, guard } = await installedGuard()
		mock.emit("Fetch.requestPaused", mock.paused({ requestId: "fetch-one", networkId: "network-chain" }))
		mock.emit(
			"Fetch.requestPaused",
			mock.paused({
				requestId: "fetch-one",
				networkId: "network-chain",
				responseStatusCode: 302,
				responseHeaders: [{ name: "Location", value: "https://public.example/two" }],
			}),
		)
		mock.emit("Network.dataReceived", { requestId: "network-chain", dataLength: MAX_BYTES + 1 })
		mock.emit(
			"Fetch.requestPaused",
			mock.paused({
				requestId: "fetch-two",
				networkId: "network-chain",
				request: { url: "https://public.example/two" },
				redirectedRequestId: "fetch-one",
			}),
		)
		mock.emit("Network.dataReceived", { requestId: "network-chain", dataLength: MAX_BYTES })

		expect(guard.mainResponseTooLarge()).toBe(false)
		expect(mock.commands("Page.stopLoading")).toEqual([])
	})
})

describe("HTTPS downgrade guard lifecycle", () => {
	it("enables request-stage interception before returning and tears down listeners and session", async () => {
		const { mock, guard } = await installedGuard()

		expect(mock.newCDPSession).toHaveBeenCalledOnce()
		expect(mock.commands("Network.enable")).toEqual([["Network.enable"]])
		expect(mock.commands("Fetch.enable")).toEqual([
			[
				"Fetch.enable",
				{
					handleAuthRequests: true,
					patterns: [
						{ urlPattern: "*", requestStage: "Request" },
						{ urlPattern: "*", requestStage: "Response" },
					],
				},
			],
		])

		await guard.close()
		await guard.close()

		expect(mock.listenerCount()).toBe(0)
		expect(mock.commands("Fetch.disable")).toHaveLength(1)
		expect(mock.commands("Network.disable")).toHaveLength(1)
		expect(mock.session.detach).toHaveBeenCalledOnce()
	})

	it.each([
		"Page.enable",
		"Network.enable",
		"Fetch.enable",
		"Page.getFrameTree",
	])("fails closed and detaches when %s setup fails", async (method) => {
		const mock = mockPage()
		mock.session.send.mockImplementation(async (called: string) => {
			if (called === method) throw new Error(`${method} failed`)
			if (called === "Page.getFrameTree") {
				return { frameTree: { frame: { id: MAIN_FRAME, url: "about:blank" } } }
			}
			return {}
		})

		await expect(
			installHTTPSDowngradeGuard(mock.page, "https://public.example/", undefined, MAX_BYTES),
		).rejects.toThrow(`${method} failed`)
		expect(mock.listenerCount()).toBe(0)
		expect(mock.session.detach).toHaveBeenCalledOnce()
	})

	it("fails before a session exists if CDP attachment fails", async () => {
		const newCDPSession = vi.fn().mockRejectedValue(new Error("no CDP session"))
		const page = { context: () => ({ newCDPSession }) } as unknown as Page

		await expect(installHTTPSDowngradeGuard(page, "https://public.example/", undefined, MAX_BYTES)).rejects.toThrow(
			"no CDP session",
		)
	})
})
