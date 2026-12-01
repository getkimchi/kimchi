/**
 * The part of A2A that session messages speak: text messages, tasks a client polls, and cancel, over the JSON-RPC
 * binding. Names and shapes follow the A2A specification at tag v1.0.1 (a2aproject/A2A, specification/a2a.proto in
 * ProtoJSON: camelCase fields, enum values by their names).
 */

export const A2A_VERSION = "1.0"
export const AGENT_CARD_PATH = "/.well-known/agent-card.json"

/** JSON-RPC 2.0 codes, and A2A's own from section 5.4. */
export const RPC_ERRORS = {
	parse: -32700,
	invalidRequest: -32600,
	methodNotFound: -32601,
	invalidParams: -32602,
	internal: -32603,
	taskNotFound: -32001,
	taskNotCancelable: -32002,
	pushNotificationNotSupported: -32003,
	unsupportedOperation: -32004,
	contentTypeNotSupported: -32005,
	versionNotSupported: -32009,
} as const

const TASK_STATES = [
	"TASK_STATE_SUBMITTED",
	"TASK_STATE_WORKING",
	"TASK_STATE_COMPLETED",
	"TASK_STATE_FAILED",
	"TASK_STATE_CANCELED",
	"TASK_STATE_INPUT_REQUIRED",
	"TASK_STATE_REJECTED",
	"TASK_STATE_AUTH_REQUIRED",
] as const
export type TaskState = (typeof TASK_STATES)[number]

/** A task in one of these takes no more messages. */
export const TERMINAL_STATES: readonly TaskState[] = [
	"TASK_STATE_COMPLETED",
	"TASK_STATE_FAILED",
	"TASK_STATE_CANCELED",
	"TASK_STATE_REJECTED",
]

export interface TextPart {
	text: string
}

export interface A2aMessage {
	messageId: string
	contextId?: string
	taskId?: string
	role: "ROLE_USER" | "ROLE_AGENT"
	parts: TextPart[]
	metadata?: Record<string, unknown>
}

export interface Task {
	id: string
	contextId: string
	status: { state: TaskState; message?: A2aMessage; timestamp?: string }
	artifacts?: Array<{ artifactId: string; name?: string; parts: TextPart[] }>
	history?: A2aMessage[]
}

export interface RpcError {
	code: number
	message: string
}

export interface RpcRequest {
	id: string | number
	method: string
	params: unknown
}

/** What a client's SendMessage asks of this session. */
export interface SendRequest {
	message: A2aMessage
	text: string
	/** Messages in a row so far, as a Kimchi sender counts them; 0 from any other client. */
	hops: number
	/** The sender's name, from a Kimchi sender. */
	from?: string
	returnImmediately: boolean
}

export const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value)

export const isRpcError = (value: unknown): value is RpcError =>
	isObject(value) && typeof value.code === "number" && typeof value.message === "string"

/** A JSON-RPC 2.0 request (section 9.3), or the error that answers it. Batches are not supported. */
export function readRpcRequest(value: unknown): RpcRequest | RpcError {
	if (
		!isObject(value) ||
		value.jsonrpc !== "2.0" ||
		typeof value.method !== "string" ||
		(typeof value.id !== "string" && typeof value.id !== "number")
	)
		return { code: RPC_ERRORS.invalidRequest, message: "Request payload validation error" }
	return { id: value.id, method: value.method, params: value.params }
}

const invalid = (field: string): RpcError => ({
	code: RPC_ERRORS.invalidParams,
	message: `Invalid parameters: ${field}`,
})

const optionalString = (value: unknown) => value === undefined || typeof value === "string"

const textOf = (parts: TextPart[]) => parts.map((part) => part.text).join("\n")

/** SendMessage's params (SendMessageRequest), or why they cannot be taken. Only text parts are. */
export function readSendRequest(params: unknown): SendRequest | RpcError {
	if (!isObject(params) || !isObject(params.message)) return invalid("message")
	const { message, configuration } = params
	if (typeof message.messageId !== "string" || message.messageId === "") return invalid("message.messageId")
	if (message.role !== "ROLE_USER") return invalid("message.role")
	if (!Array.isArray(message.parts) || message.parts.length === 0) return invalid("message.parts")
	if (!optionalString(message.taskId)) return invalid("message.taskId")
	if (!optionalString(message.contextId)) return invalid("message.contextId")
	if (message.metadata !== undefined && !isObject(message.metadata)) return invalid("message.metadata")
	if (configuration !== undefined && !isObject(configuration)) return invalid("configuration")
	const returnImmediately = configuration?.returnImmediately ?? false
	if (typeof returnImmediately !== "boolean") return invalid("configuration.returnImmediately")
	if (!message.parts.every((part) => isObject(part) && typeof part.text === "string"))
		return { code: RPC_ERRORS.contentTypeNotSupported, message: "Only text parts are supported" }
	// A Kimchi sender says how many messages passed in a row and who it is; any other client counts as a first message.
	const kimchi = isObject(message.metadata?.kimchi) ? message.metadata.kimchi : {}
	const hops = kimchi.hops ?? 0
	if (typeof hops !== "number" || !Number.isSafeInteger(hops) || hops < 0)
		return invalid("message.metadata.kimchi.hops")
	const name = isObject(kimchi.from) && typeof kimchi.from.name === "string" ? kimchi.from.name.trim() : ""
	const taken = message as unknown as A2aMessage
	return { message: taken, text: textOf(taken.parts), hops, from: name || undefined, returnImmediately }
}

/** GetTask's and CancelTask's task id. */
export function readTaskId(params: unknown): string | RpcError {
	return isObject(params) && typeof params.id === "string" && params.id !== "" ? params.id : invalid("id")
}

const isTextParts = (value: unknown): value is TextPart[] =>
	Array.isArray(value) && value.every((part) => isObject(part))

/** A message a peer answered with, as far as a client reads it; undefined when it is not one. */
export function readMessage(value: unknown): A2aMessage | undefined {
	return isObject(value) && isTextParts(value.parts) ? (value as unknown as A2aMessage) : undefined
}

/** A task a peer answered with, as far as a client reads it; undefined when it is not one. */
export function readTask(value: unknown): Task | undefined {
	if (!isObject(value) || typeof value.id !== "string" || value.id === "" || !isObject(value.status)) return undefined
	const { state, message } = value.status
	if (!TASK_STATES.some((known) => known === state)) return undefined
	if (message !== undefined && !readMessage(message)) return undefined
	if (value.artifacts !== undefined) {
		if (!Array.isArray(value.artifacts)) return undefined
		if (!value.artifacts.every((artifact) => isObject(artifact) && isTextParts(artifact.parts))) return undefined
	}
	return value as unknown as Task
}

/** Only the text of parts a peer sent; other kinds of part are left out. */
export const peerText = (parts: TextPart[]) =>
	parts
		.flatMap((part) => (typeof part.text === "string" ? [part.text] : []))
		.join("\n")
		.trim()
