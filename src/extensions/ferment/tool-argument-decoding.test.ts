import type { ToolCall } from "@earendil-works/pi-ai"
import { validateToolArguments } from "@earendil-works/pi-ai"
import { describe, expect, it } from "vitest"

type JsonSchema = Record<string, unknown>

const arrayOfStrings: JsonSchema = { type: "array", items: { type: "string" } }
const objectWithArray: JsonSchema = {
	type: "object",
	properties: { xs: arrayOfStrings },
	required: ["xs"],
}

function validate(schema: JsonSchema, args: Record<string, unknown>) {
	return validateToolArguments(
		{
			name: "decode-test",
			description: "test JSON-encoded tool argument decoding",
			parameters: schema,
		},
		{
			type: "toolCall",
			id: "decode-test-call",
			name: "decode-test",
			arguments: args,
		} as ToolCall,
	)
}

describe("JSON-encoded tool arguments", () => {
	it.each([
		{
			name: "decodes a direct property",
			schema: { type: "object", properties: { xs: arrayOfStrings } },
			args: { xs: '["a"]' },
			expected: { xs: ["a"] },
		},
		{
			name: "decodes a property inside anyOf",
			schema: { type: "object", properties: { payload: { anyOf: [objectWithArray, { type: "null" }] } } },
			args: { payload: { xs: '["a"]' } },
			expected: { payload: { xs: ["a"] } },
		},
		{
			name: "decodes a property inside oneOf",
			schema: { type: "object", properties: { payload: { oneOf: [objectWithArray, { type: "null" }] } } },
			args: { payload: { xs: '["a"]' } },
			expected: { payload: { xs: ["a"] } },
		},
		{
			name: "decodes a property inside allOf",
			schema: { type: "object", properties: { payload: { allOf: [objectWithArray] } } },
			args: { payload: { xs: '["a"]' } },
			expected: { payload: { xs: ["a"] } },
		},
		{
			name: "decodes additionalProperties",
			schema: { type: "object", additionalProperties: objectWithArray },
			args: { payload: { xs: '["a"]' } },
			expected: { payload: { xs: ["a"] } },
		},
		{
			name: "decodes tuple items by position",
			schema: {
				type: "object",
				properties: { pair: { type: "array", items: [arrayOfStrings, { type: "string" }] } },
			},
			args: { pair: ['["a"]', "b"] },
			expected: { pair: [["a"], "b"] },
		},
		{
			name: "decodes a local $defs ref",
			schema: {
				type: "object",
				$defs: { Payload: objectWithArray },
				properties: { payload: { $ref: "#/$defs/Payload" } },
			},
			args: { payload: { xs: '["a"]' } },
			expected: { payload: { xs: ["a"] } },
		},
		{
			name: "decodes a local definitions ref",
			schema: {
				type: "object",
				definitions: { Payload: objectWithArray },
				properties: { payload: { $ref: "#/definitions/Payload" } },
			},
			args: { payload: { xs: '["a"]' } },
			expected: { payload: { xs: ["a"] } },
		},
		{
			name: "decodes matching patternProperties",
			schema: { type: "object", patternProperties: { "^payload": objectWithArray } },
			args: { "payload-one": { xs: '["a"]' } },
			expected: { "payload-one": { xs: ["a"] } },
		},
		{
			name: "decodes through a recursive ref without looping",
			schema: {
				type: "object",
				$defs: {
					Node: {
						type: "object",
						properties: { xs: arrayOfStrings, next: { $ref: "#/$defs/Node" } },
						required: ["xs"],
					},
				},
				properties: { root: { $ref: "#/$defs/Node" } },
			},
			args: { root: { xs: '["a"]', next: { xs: '["b"]' } } },
			expected: { root: { xs: ["a"], next: { xs: ["b"] } } },
		},
	])("$name", ({ schema, args, expected }) => {
		expect(validate(schema, args)).toEqual(expected)
	})

	it("decodes sibling properties after an anyOf variant accepts the object", () => {
		const schema = {
			type: "object",
			properties: { kind: { type: "string" }, xs: arrayOfStrings },
			anyOf: [{ required: ["kind"] }, { required: ["other"] }],
		}

		expect(validate(schema, { kind: "k", xs: '["a"]' })).toEqual({ kind: "k", xs: ["a"] })
	})

	it.each([
		{
			name: "items",
			itemSchema: { items: { type: "string" } },
			encoded: '["a"]',
			expected: ["a"],
		},
		{
			name: "prefixItems",
			itemSchema: { prefixItems: [{ type: "string" }] },
			encoded: '["a"]',
			expected: ["a"],
		},
		{
			name: "an empty object as an empty items array",
			itemSchema: { items: { type: "string" } },
			encoded: "{}",
			expected: [],
		},
	])("decodes an implicit array schema with $name", ({ itemSchema, encoded, expected }) => {
		const schema = { type: "object", properties: { xs: itemSchema } }

		expect(validate(schema, { xs: encoded })).toEqual({ xs: expected })
	})

	it("keeps an original string when a boolean anyOf schema accepts it", () => {
		const schema = { type: "object", properties: { xs: { anyOf: [true, arrayOfStrings] } } }

		expect(validate(schema, { xs: "42" })).toEqual({ xs: "42" })
	})

	it("keeps a JSON-looking string when an anyOf variant accepts strings", () => {
		const schema = {
			type: "object",
			properties: { payload: { anyOf: [{ type: "string" }, objectWithArray] } },
		}
		const encoded = '{"xs":["a"]}'

		expect(validate(schema, { payload: encoded })).toEqual({ payload: encoded })
	})

	it.each([
		"anyOf",
		"oneOf",
	] as const)("keeps an unchanged string when a later %s string variant accepts it", (keyword) => {
		const schema = {
			type: "object",
			properties: {
				payload: { [keyword]: [{ type: "array", items: { type: "number" } }, { type: "string" }] },
			},
		}

		expect(validate(schema, { payload: "[1,2]" })).toEqual({ payload: "[1,2]" })
	})

	it("preserves ordinary pi-schema coercion for later union variants", () => {
		const schema = {
			type: "object",
			properties: { payload: { anyOf: [arrayOfStrings, { type: "number" }] } },
		}

		expect(validate(schema, { payload: "42" })).toEqual({ payload: 42 })
	})

	it("keeps transcript arguments intact while decoding a cloned value", () => {
		const schema = {
			type: "object",
			properties: { payload: { anyOf: [objectWithArray, { type: "null" }] } },
		}
		const args = { payload: { xs: '["a"]' } }

		validate(schema, args)

		expect(args).toEqual({ payload: { xs: '["a"]' } })
	})

	it.each([
		{
			name: "rejects decoded JSON with the wrong shape inside anyOf",
			schema: { type: "object", properties: { payload: { anyOf: [objectWithArray, { type: "null" }] } } },
			args: { payload: { xs: '{"wrong":true}' } },
		},
		{
			name: "rejects decoded JSON with the wrong shape behind a local ref",
			schema: {
				type: "object",
				$defs: { Payload: objectWithArray },
				properties: { payload: { $ref: "#/$defs/Payload" } },
			},
			args: { payload: { xs: '{"wrong":true}' } },
		},
	])("$name", ({ schema, args }) => {
		expect(() => validate(schema, args)).toThrow(/JSON-encoded argument must decode to array\./)
	})

	it("defers nullable wrong shapes to pi-schema validation", () => {
		const schema = { type: "object", properties: { xs: { type: ["array", "null"], items: { type: "string" } } } }
		let message: string | undefined

		try {
			validate(schema, { xs: "null" })
		} catch (error: unknown) {
			message = (error as Error).message
		}

		expect(message).toContain("- xs: expected array or null, got string")
		expect(message).not.toContain("JSON-encoded argument must decode")
	})

	it("formats wrong-shape decoding errors with tool name, field path and received arguments", () => {
		const schema = {
			type: "object",
			properties: { payload: { anyOf: [objectWithArray, { type: "null" }] } },
		}
		let message: string | undefined

		try {
			validate(schema, { payload: { xs: "42" } })
		} catch (error: unknown) {
			message = (error as Error).message
		}

		expect(message).toBe(`Validation failed for tool "decode-test":
  - payload.xs: JSON-encoded argument must decode to array.

Received arguments:
{
  "payload": {
    "xs": "42"
  }
}`)
	})
})
