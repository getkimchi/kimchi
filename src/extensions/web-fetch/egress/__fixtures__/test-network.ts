import net from "node:net"
import type { ConnectFn, LookupFn } from "../dialer.js"

export interface TestNetwork {
	lookup: LookupFn
	connect: ConnectFn
	setRecords(name: string, answers: string[] | ((call: number) => string[])): void
	route(address: string, port: number, loopbackPort: number): void
	lookupCalls: string[]
	connectCalls: Array<{ host: string; port: number }>
}

export function createTestNetwork(): TestNetwork {
	const records = new Map<string, string[] | ((call: number) => string[])>()
	const recordCalls = new Map<string, number>()
	const routes = new Map<string, number>()
	const lookupCalls: string[] = []
	const connectCalls: Array<{ host: string; port: number }> = []

	return {
		lookupCalls,
		connectCalls,
		setRecords(name, answers) {
			recordCalls.set(name, 0)
			records.set(name, answers)
		},
		route(address, port, loopbackPort) {
			routes.set(`${address}:${port}`, loopbackPort)
		},
		async lookup(hostname) {
			lookupCalls.push(hostname)
			const answers = records.get(hostname)
			if (answers === undefined) {
				throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: "ENOTFOUND" })
			}
			const call = (recordCalls.get(hostname) ?? 0) + 1
			recordCalls.set(hostname, call)
			const addresses = typeof answers === "function" ? answers(call) : answers
			return addresses.map((address) => ({ address, family: net.isIP(address) }))
		},
		connect(target) {
			connectCalls.push({ ...target })
			const loopbackPort = routes.get(`${target.host}:${target.port}`)
			return net.connect(loopbackPort === undefined ? target : { host: "127.0.0.1", port: loopbackPort })
		},
	}
}
