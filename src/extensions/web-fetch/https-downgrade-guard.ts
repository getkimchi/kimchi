import type { CDPSession, Page } from "playwright"

type HTTPProtocol = "http:" | "https:"

interface HTTPSource {
	protocol: HTTPProtocol
	url: string
}

interface FrameSource {
	http?: HTTPSource
	parentId?: string
}

export interface MainNavigationDowngrade {
	/** Present when the preceding HTTPS URL is known. */
	fromURL?: string
	toURL: string
	/** An HTTP redirect with no retained predecessor is blocked fail-closed too. */
	unverifiedPredecessor?: boolean
}

export interface HTTPSDowngradeGuard {
	/** Recorded independently of the error text Chromium happens to produce. */
	mainNavigationDowngrade(): MainNavigationDowngrade | undefined
	close(): Promise<void>
}

/**
 * Intercepts request-stage Fetch events before Chromium hands them to the local proxy.
 *
 * Fetch request IDs, not Network request IDs, are the redirect-chain links here. The
 * predecessor entries deliberately live until session teardown so HTTPS -> HTTPS -> HTTP
 * cannot lose its HTTPS provenance on an intermediate hop.
 */
export async function installHTTPSDowngradeGuard(
	page: Page,
	initialURL: string,
	proxyCredentials: { username: string; password: string } | undefined,
): Promise<HTTPSDowngradeGuard> {
	const session = await page.context().newCDPSession(page)
	const requestSources = new Map<string, HTTPSource>()
	const frames = new Map<string, FrameSource>()
	const proxyAuthAttempts = new Set<string>()
	let mainFrameId: string | undefined
	let mainDowngrade: MainNavigationDowngrade | undefined
	let fetchEnabled = false
	let closed = false

	const sourceForFrame = (frameId: string): HTTPSource | undefined => {
		const visited = new Set<string>()
		let currentId: string | undefined = frameId
		while (currentId !== undefined && !visited.has(currentId)) {
			visited.add(currentId)
			const frame = frames.get(currentId)
			if (frame?.http) return frame.http
			currentId = frame?.parentId
		}
		return undefined
	}

	const isMainNavigation = (event: { frameId: string; resourceType: string }): boolean =>
		event.resourceType === "Document" && event.frameId === mainFrameId

	const recordMainDowngrade = (downgrade: MainNavigationDowngrade): void => {
		mainDowngrade ??= downgrade
	}

	const onRequestPaused = (event: {
		requestId: string
		request: { url: string }
		frameId: string
		resourceType: string
		redirectedRequestId?: string
		responseStatusCode?: number
		responseErrorReason?: string
		responseHeaders?: Array<{ name: string; value: string }>
	}): void => {
		if (closed) return
		if (event.responseStatusCode !== undefined || event.responseErrorReason !== undefined) {
			const status = event.responseStatusCode ?? 0
			const redirect = [301, 302, 303, 307, 308].includes(status)
			const location = event.responseHeaders?.find((header) => header.name.toLowerCase() === "location")?.value
			const source = httpSource(event.request.url)
			let next: HTTPSource | undefined
			if (location && redirect) {
				try {
					next = httpSource(new URL(location, event.request.url).href)
				} catch {
					// Chromium handles an invalid Location without reaching a downgrade.
				}
			}
			if (source?.protocol === "https:" && next?.protocol === "http:") {
				if (isMainNavigation(event)) recordMainDowngrade({ fromURL: source.url, toURL: next.url })
				failRequest(session, event.requestId)
			} else {
				continueRequest(session, event.requestId)
			}
			return
		}
		const next = httpSource(event.request.url)
		if (next) requestSources.set(event.requestId, next)

		let source: HTTPSource | undefined
		let unverifiedPredecessor = false
		if (event.redirectedRequestId !== undefined) {
			source = requestSources.get(event.redirectedRequestId)
			unverifiedPredecessor = source === undefined && next?.protocol === "http:"
		} else {
			source = sourceForFrame(event.frameId)
		}

		const downgrade = source?.protocol === "https:" && next?.protocol === "http:"
		if (!downgrade && !unverifiedPredecessor) {
			continueRequest(session, event.requestId)
			return
		}

		if (isMainNavigation(event)) {
			recordMainDowngrade({
				fromURL: source?.url,
				toURL: event.request.url,
				unverifiedPredecessor: unverifiedPredecessor || undefined,
			})
		}
		failRequest(session, event.requestId)
	}

	const rememberFrame = (frame: { id: string; url: string; parentId?: string }): void => {
		const previous = frames.get(frame.id)
		frames.set(frame.id, { http: httpSource(frame.url) ?? previous?.http, parentId: frame.parentId })
	}
	const onFrameAttached = (event: { frameId: string; parentFrameId: string }): void => {
		// Attachment carries IDs only. Until the child commits its own HTTP URL,
		// its source is inherited from the parent frame.
		frames.set(event.frameId, { parentId: event.parentFrameId })
	}
	const onFrameNavigated = (event: { frame: { id: string; url: string; parentId?: string } }): void => {
		rememberFrame(event.frame)
	}
	const onFrameDetached = (event: { frameId: string }): void => {
		frames.delete(event.frameId)
	}
	const onAuthRequired = (event: { requestId: string; authChallenge?: { source?: "Server" | "Proxy" } }): void => {
		if (closed) return
		// Fetch interception suppresses Chromium's automatic proxy authentication.
		// Supply only this page's proxy credentials to Proxy challenges, never to a Server.
		let authChallengeResponse:
			| { response: "Default" }
			| { response: "CancelAuth" }
			| { response: "ProvideCredentials"; username: string; password: string } = { response: "Default" }
		if (event.authChallenge?.source === "Proxy" && proxyCredentials) {
			authChallengeResponse = proxyAuthAttempts.has(event.requestId)
				? { response: "CancelAuth" }
				: { response: "ProvideCredentials", ...proxyCredentials }
			proxyAuthAttempts.add(event.requestId)
		}
		void session.send("Fetch.continueWithAuth", { requestId: event.requestId, authChallengeResponse }).catch(() => {})
	}

	session.on("Fetch.requestPaused", onRequestPaused)
	session.on("Fetch.authRequired", onAuthRequired)
	session.on("Page.frameAttached", onFrameAttached)
	session.on("Page.frameNavigated", onFrameNavigated)
	session.on("Page.frameDetached", onFrameDetached)

	const close = async (): Promise<void> => {
		if (closed) return
		closed = true
		session.off("Fetch.requestPaused", onRequestPaused)
		session.off("Fetch.authRequired", onAuthRequired)
		session.off("Page.frameAttached", onFrameAttached)
		session.off("Page.frameNavigated", onFrameNavigated)
		session.off("Page.frameDetached", onFrameDetached)
		requestSources.clear()
		frames.clear()
		proxyAuthAttempts.clear()
		if (fetchEnabled) await session.send("Fetch.disable").catch(() => {})
		await session.detach().catch(() => {})
	}

	try {
		await session.send("Page.enable")
		await session.send("Fetch.enable", {
			handleAuthRequests: true,
			patterns: [
				{ urlPattern: "*", requestStage: "Request" },
				// Rejecting the redirect response itself also covers Chromium's
				// subresource retry path, before a cleartext target request exists.
				{ urlPattern: "*", requestStage: "Response" },
			],
		})
		fetchEnabled = true
		const { frameTree } = await session.send("Page.getFrameTree")
		const rememberTree = (tree: typeof frameTree): void => {
			rememberFrame(tree.frame)
			for (const child of tree.childFrames ?? []) rememberTree(child)
		}
		rememberTree(frameTree)
		mainFrameId = frameTree.frame.id
		// A direct main-frame navigation has no redirectedRequestId. Use the explicit
		// page.goto URL as its source, so only an initial HTTP navigation stays allowed.
		frames.set(mainFrameId, {
			http: httpSource(initialURL),
			parentId: frameTree.frame.parentId,
		})
	} catch (error) {
		await close()
		throw error
	}

	return {
		mainNavigationDowngrade: () => mainDowngrade,
		close,
	}
}

function httpSource(url: string): HTTPSource | undefined {
	let parsed: URL
	try {
		parsed = new URL(url)
	} catch {
		return undefined
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined
	return { protocol: parsed.protocol, url }
}

function continueRequest(session: CDPSession, requestId: string): void {
	void session.send("Fetch.continueRequest", { requestId }).catch(() => {})
}

function failRequest(session: CDPSession, requestId: string): void {
	void session.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }).catch(() => {})
}
