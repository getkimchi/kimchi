import http from "node:http"
import { expect, it } from "vitest"
import { startCountingServer, startFakeUpstreamProxy } from "./servers.js"

it("replaces Host from an absolute-form target before forwarding, as RFC 9112 requires", async () => {
	let receivedHost: string | undefined
	const origin = await startCountingServer((request, response) => {
		receivedHost = request.headers.host
		response.end("ok")
	})
	const proxy = await startFakeUpstreamProxy()
	proxy.route("93.184.215.14", origin.port)

	try {
		const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
			const request = http.request(
				{
					host: "127.0.0.1",
					port: proxy.port,
					path: "http://93.184.215.14/absolute?q=1",
					headers: { Host: "public.test" },
				},
				resolve,
			)
			request.once("error", reject)
			request.end()
		})
		response.resume()
		await new Promise<void>((resolve) => response.once("end", resolve))

		expect(response.statusCode).toBe(200)
		expect(proxy.forwards[0]?.headers.host).toBe("public.test")
		expect(receivedHost).toBe("93.184.215.14")
		expect(origin.requests).toEqual(["GET /absolute?q=1"])
	} finally {
		await proxy.close()
		await origin.close()
	}
})
