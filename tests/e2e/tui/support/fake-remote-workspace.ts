// Fake control plane and workspace worker for the /remote-workspace e2e tests.
// One HTTP server serves both: workspace uris point back at it under /w/<id>,
// so the worker client and the readiness probe reach the same process.

import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { WebSocketServer } from "ws"

export interface FakeWorkspace {
	id: string
	description: string
	status: "ACTIVE" | "INITIALIZING" | "SUSPENDED" | "ARCHIVED"
	createTime?: string
}

export interface FakeSession {
	name: string
	alive: boolean
	clientConnected: boolean
	lastActivityAt?: string
}

export type ProbeAuthenticationStep = "verify" | "get" | "exchange"

export interface FakeRemoteWorkspaceOptions {
	/** Control one probe authentication round after the initial workspace list. */
	probeAuth?: {
		/** Leave this step unanswered until the client aborts it. */
		holdAt?: ProbeAuthenticationStep
		/** Delays for steps in the selected round, in milliseconds. */
		delays?: Partial<Record<ProbeAuthenticationStep, number>>
		/** Probe rounds start at 1; round 2 is normally the saved-chat preload. */
		round?: number
	}
	/** Default "org-fake". */
	organizationId?: string
	/** Default "user-fake". */
	userId?: string
	workspaces?: FakeWorkspace[]
	/** By workspace id. */
	sessions?: Record<string, FakeSession[]>
	/** The org's workspace templates, served as one page. */
	templates?: FakeTemplate[]
	/** The first PUT that would create a workspace answers this instead. */
	createFailure?: { status: number; body: unknown }
	/** The org's OAuth apps, as the oauth-apps API returns them. */
	oauthApps?: FakeOAuthApp[]
	/** The user's credentials. */
	secrets?: FakeSecret[]
	/** startupcompletedz answers 503 until releaseStartup(), so a test can see a wake in progress. */
	startupHeld?: boolean
}

export interface FakeSecret {
	id: string
	/** The env name a workspace gets it under. */
	env: string
	name: string
	hostPattern: string
}

export interface FakeOAuthApp {
	id: string
	name: string
	hostPatterns: string[]
	/** Default CONNECTION_STATE_UNSPECIFIED. */
	callerState?: string
	/** Set for MCP-only (DCR) apps. */
	discovery?: unknown
}

/**
 * An org with GitHub and GitLab apps, one non-git app and one MCP-only (DCR)
 * app. Listed out of order, so a test can check the wizard sorts them.
 */
export const MIXED_OAUTH_APPS: FakeOAuthApp[] = [
	{ id: "sentry", name: "Sentry", hostPatterns: ["sentry.io", "*.sentry.io"] },
	{ id: "gl", name: "Gitlab", hostPatterns: ["gitlab.com"] },
	{
		id: "sentry-mcp",
		name: "Sentry MCP server",
		hostPatterns: ["mcp.sentry.dev"],
		discovery: { mode: "MODE_MCP_DCR" },
	},
	{ id: "gh", name: "Github", hostPatterns: ["github.com"] },
]

export interface FakeTemplate {
	id: string
	name: string
	description: string
	spec?: { resources?: { cpu?: string; memory?: string; pvcSize?: string } }
}

export interface FakeRemoteWorkspace {
	/** http://127.0.0.1:<port>; set it as KIMCHI_REMOTE_ENDPOINT through seedHome. */
	baseUrl: string
	/** Every request, including unknown routes (they answer 404). */
	calls: Array<{ method: string; path: string; body: unknown }>
	/** Probe authentication starts, responses and client disconnects, with wall-clock times. */
	probeEvents: Array<{
		step: ProbeAuthenticationStep
		round: number
		event: "start" | "response" | "aborted"
		at: number
	}>
	/** Lets startupcompletedz answer 200 again. */
	releaseStartup(): void
	close(): Promise<void>
}

const API = "/ai-optimizer/v1beta"

export async function startFakeRemoteWorkspace(options: FakeRemoteWorkspaceOptions = {}): Promise<FakeRemoteWorkspace> {
	const organizationId = options.organizationId ?? "org-fake"
	const userId = options.userId ?? "user-fake"
	const workspaces = (options.workspaces ?? []).map((w) => ({ ...w }))
	const sessions = options.sessions ?? {}
	const templates = options.templates ?? []
	const secrets = options.secrets ?? []
	let createFailure = options.createFailure
	let startupHeld = options.startupHeld ?? false
	const oauthApps = (options.oauthApps ?? []).map((a) => ({
		...a,
		callerState: a.callerState ?? "CONNECTION_STATE_UNSPECIFIED",
	}))
	// GETs of an app since its last login:start; the second one reports the sign-in as done.
	const pollsSinceStart = new Map<string, number>()
	const calls: FakeRemoteWorkspace["calls"] = []
	const probeEvents: FakeRemoteWorkspace["probeEvents"] = []
	let baseUrl = ""
	let workspaceListServed = false
	let probeRound = 0
	let currentProbeRound = 0

	const item = (w: FakeWorkspace) => ({
		id: w.id,
		description: w.description,
		status: w.status,
		uri: `${baseUrl.replace(/^http:/, "ws:")}/w/${w.id}`,
		createTime: w.createTime ?? "2026-12-01T00:00:00Z",
	})

	const orgPath = `${API}/organizations/${organizationId}`
	const workspacePath = new RegExp(`^${orgPath}/workspaces/([^/:]+)$`)
	const resumePath = new RegExp(`^${orgPath}/workspaces/([^/:]+):resume$`)
	const oauthAppPath = new RegExp(`^${orgPath}/oauth-apps/([^/:]+)$`)
	const loginStartPath = new RegExp(`^${orgPath}/oauth-apps/([^/:]+)/login:start$`)
	const workerPath = /^\/w\/([^/]+)(\/.*)$/

	const server = createServer((req, res) => {
		const chunks: Buffer[] = []
		req.on("data", (chunk: Buffer) => chunks.push(chunk))
		req.on("end", () => {
			const url = new URL(req.url ?? "/", "http://127.0.0.1")
			const method = req.method ?? "GET"
			const raw = Buffer.concat(chunks).toString("utf-8")
			let body: unknown
			try {
				body = raw ? JSON.parse(raw) : undefined
			} catch {
				// Multipart session creates are not JSON; keep the raw text.
				body = raw
			}
			calls.push({ method, path: `${url.pathname}${url.search}`, body })

			const reply = (status: number, payload: unknown) => {
				res.writeHead(status, { "Content-Type": "application/json" })
				res.end(JSON.stringify(payload))
			}
			const find = (id: string | undefined) => workspaces.find((w) => w.id === id)
			const path = url.pathname
			const probeReply = (step: ProbeAuthenticationStep, respond: () => void) => {
				if (!workspaceListServed) return respond()
				const round = currentProbeRound
				probeEvents.push({ step, round, event: "start", at: Date.now() })
				const control = options.probeAuth
				const controlled = round === (control?.round ?? 1)
				const held = controlled && control?.holdAt === step
				const delay = controlled ? (control?.delays?.[step] ?? 0) : 0
				let settled = false
				let timer: NodeJS.Timeout | undefined
				const finish = () => {
					if (settled || res.destroyed) return
					settled = true
					if (timer) clearTimeout(timer)
					probeEvents.push({ step, round, event: "response", at: Date.now() })
					respond()
				}
				res.on("close", () => {
					if (settled) return
					settled = true
					if (timer) clearTimeout(timer)
					probeEvents.push({ step, round, event: "aborted", at: Date.now() })
				})
				if (held) return
				if (delay > 0) timer = setTimeout(finish, delay)
				else finish()
			}

			if (method === "POST" && path === `${API}/workspace-tokens:verifyKey`) {
				if (workspaceListServed) {
					probeRound++
					currentProbeRound = probeRound
				}
				return probeReply("verify", () => reply(200, { organizationId, userId }))
			}
			if (method === "POST" && path === `${API}/workspace-tokens:exchange`) {
				const id = (body as { workspaceId?: string } | undefined)?.workspaceId
				return probeReply("exchange", () =>
					reply(200, { token: `tok-${id}`, expireTime: new Date(Date.now() + 2 * 3_600_000).toISOString() }),
				)
			}
			if (method === "GET" && path === `${orgPath}/workspaces`) {
				// Same as the real API: `statuses` filters, no `statuses` lists every status.
				const statuses = url.searchParams.getAll("statuses")
				const listed = statuses.length > 0 ? workspaces.filter((w) => statuses.includes(w.status)) : workspaces
				workspaceListServed = true
				return reply(200, { items: listed.map(item) })
			}
			if (method === "GET" && path === `${orgPath}/quotas:usage`) {
				return reply(200, {})
			}
			if (method === "GET" && path === `${orgPath}/workspace-templates`) {
				return reply(200, { items: templates, nextPageCursor: "" })
			}
			if (method === "GET" && path === `${orgPath}/workspaces:getSecretMappings`) {
				return reply(200, { mappings: Object.fromEntries(secrets.map((s) => [s.env, s.id])) })
			}
			if (method === "GET" && path === `${orgPath}/secrets`) {
				const items = secrets.map(({ id, name, hostPattern }) => ({ id, name, hostPattern }))
				return reply(200, { items, nextPageCursor: "" })
			}
			if (method === "GET" && path === `${orgPath}/oauth-apps`) {
				return reply(200, { items: oauthApps, nextPageCursor: "" })
			}
			const loginStart = loginStartPath.exec(path)
			if (method === "POST" && loginStart) {
				const app = oauthApps.find((a) => a.id === loginStart[1])
				if (!app) return reply(404, { message: "oauth app not found" })
				pollsSinceStart.set(app.id, 0)
				return reply(200, { authorizeUri: `https://example.test/authorize?app=${app.id}`, state: "s" })
			}
			const oauthApp = oauthAppPath.exec(path)
			if (method === "GET" && oauthApp) {
				const app = oauthApps.find((a) => a.id === oauthApp[1])
				if (!app) return reply(404, { message: "oauth app not found" })
				const polls = pollsSinceStart.get(app.id)
				if (polls !== undefined) {
					// The first poll still shows the old state, so the UI shows "Waiting" first.
					if (polls + 1 >= 2) {
						app.callerState = "CONNECTION_STATE_CONNECTED"
						pollsSinceStart.delete(app.id)
					} else pollsSinceStart.set(app.id, polls + 1)
				}
				return reply(200, app)
			}
			const resume = resumePath.exec(path)
			if (method === "POST" && resume) {
				const ws = find(resume[1])
				if (!ws) return reply(404, { message: "workspace not found" })
				ws.status = "ACTIVE"
				return reply(200, {})
			}
			const one = workspacePath.exec(path)
			if (one) {
				const ws = find(one[1])
				if (!ws && method === "PUT") {
					// There is no POST create: a PUT to an unknown id creates the workspace.
					if (createFailure) {
						const failure = createFailure
						createFailure = undefined
						return reply(failure.status, failure.body)
					}
					const description = (body as { description?: string } | undefined)?.description ?? ""
					const created: FakeWorkspace = { id: one[1] as string, description, status: "ACTIVE" }
					workspaces.push(created)
					return reply(200, item(created))
				}
				if (!ws) return reply(404, { message: "workspace not found" })
				if (method === "GET") return probeReply("get", () => reply(200, item(ws)))
				if (method === "PUT") {
					ws.status = "ACTIVE"
					const description = (body as { description?: string } | undefined)?.description
					if (description) ws.description = description
					return reply(200, item(ws))
				}
			}
			const worker = workerPath.exec(path)
			if (worker && find(worker[1])) {
				const route = worker[2]
				if (method === "GET" && route === "/api/startupcompletedz") {
					return startupHeld ? reply(503, { message: "starting" }) : reply(200, {})
				}
				if (method === "GET" && route === "/api/session") {
					const map = Object.fromEntries(
						(sessions[worker[1] as string] ?? []).map((s) => [
							s.name,
							{
								alive: s.alive,
								clientConnected: s.clientConnected,
								lastActivityAt: s.lastActivityAt ?? "2026-12-01T00:00:00Z",
								agentMode: "PTY",
								agentRunning: false,
								connectedThroughBridge: false,
							},
						]),
					)
					return reply(200, map)
				}
			}
			reply(404, { message: `unexpected route ${method} ${path}` })
		})
	})

	// The PTY of a session: it prints one greeting line, so attach tests see a remote screen.
	const sockets = new WebSocketServer({ noServer: true })
	const ptyPath = /^\/w\/([^/]+)\/session\/([^/]+)\/connect$/
	server.on("upgrade", (req, socket, head) => {
		const match = ptyPath.exec(new URL(req.url ?? "/", "http://127.0.0.1").pathname)
		if (!match || !workspaces.some((w) => w.id === match[1])) {
			socket.destroy()
			return
		}
		const sessionName = decodeURIComponent(match[2] as string)
		sockets.handleUpgrade(req, socket, head, (ws) => {
			ws.send(`fake remote shell for ${sessionName}\r\n$ `)
		})
	})

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject)
		server.listen(0, "127.0.0.1", resolve)
	})
	const { port } = server.address() as AddressInfo
	baseUrl = `http://127.0.0.1:${port}`
	return {
		baseUrl,
		calls,
		probeEvents,
		releaseStartup: () => {
			startupHeld = false
		},
		close: () =>
			new Promise<void>((resolve, reject) => {
				for (const client of sockets.clients) client.terminate()
				sockets.close()
				server.closeAllConnections()
				server.close((err) => (err ? reject(err) : resolve()))
			}),
	}
}
