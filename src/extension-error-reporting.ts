import { AgentSession, type ExtensionError } from "@earendil-works/pi-coding-agent"
import { reportProblem } from "./reporting/report.js"
import { isEventName, isOwnExtension } from "./reporting/sites.js"

type ExtensionBindings = Parameters<AgentSession["bindExtensions"]>[0]

interface PatchableSession {
	sessionManager: { getSessionId(): unknown }
	bindExtensions?: AgentSession["bindExtensions"]
	_kimchiExtensionErrorReportingPatch?: boolean
}

export interface ExtensionErrorSessionClass {
	prototype: PatchableSession
}

function extensionName(extensionPath: string): string {
	const inline = /^<inline:([^>]+)>$/.exec(extensionPath)?.[1]
	return inline !== undefined && isOwnExtension(inline) ? inline : "third_party"
}

function eventName(event: string): string | undefined {
	if (event.startsWith("events:")) return "event_bus"
	return isEventName(event) ? event : undefined
}

export function installExtensionErrorReporting(
	sessionClass: ExtensionErrorSessionClass = AgentSession as unknown as ExtensionErrorSessionClass,
): void {
	try {
		const proto = sessionClass.prototype
		if (proto._kimchiExtensionErrorReportingPatch) return
		const originalBindExtensions = proto.bindExtensions
		if (!originalBindExtensions) return

		proto.bindExtensions = function (this: PatchableSession, bindings: ExtensionBindings): Promise<void> {
			const onError = bindings.onError
			if (typeof onError !== "function") return originalBindExtensions.call(this, bindings)
			const reportingOnError = (extensionError: ExtensionError): void => {
				try {
					let sessionId: unknown
					try {
						sessionId = this.sessionManager.getSessionId()
					} catch {
						// The original error listener is still useful without session metadata.
					}
					const event = eventName(extensionError.event)
					reportProblem({
						site: "extension_error",
						reason: "handler_failed",
						class: "issue",
						...(typeof sessionId === "string" ? { sessionId } : {}),
						errorText: {
							stack: extensionError.stack ?? "",
							...(typeof extensionError.error === "string" ? { message: extensionError.error } : {}),
						},
						values: {
							extension: extensionName(extensionError.extensionPath),
							...(event !== undefined ? { event } : {}),
						},
					})
				} catch {
					// Reporting must not interfere with upstream error dispatch.
				}
				try {
					onError(extensionError)
				} catch {
					// Upstream invokes extension error listeners without a try/catch.
				}
			}
			return originalBindExtensions.call(this, { ...bindings, onError: reportingOnError })
		}
		proto._kimchiExtensionErrorReportingPatch = true
	} catch {
		// A missing upstream surface leaves handler error reporting inactive.
	}
}
