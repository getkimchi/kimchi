import type { ParityCase } from "../parity.ts"

const objectWithEncodedArray = {
	type: "object",
	properties: { items: { type: "array", items: { type: "number" } } },
	required: ["items"],
} as const

/**
 * Regression cases for the 1.6 rework: top-level decoding passed while nested JSON-encoded
 * objects/arrays were lost through schema constructs upstream's old walker traversed.
 */
export const validateToolArgumentsCase = {
	module: "@earendil-works/pi-ai/dist/index.js",
	exportName: "validateToolArguments",
	inputs: [
		{
			id: "plain-property",
			tool: { name: "plain", parameters: objectWithEncodedArray },
			args: { items: '[1,"2"]' },
		},
		{
			id: "any-of",
			tool: {
				name: "any-of",
				parameters: {
					type: "object",
					properties: { payload: { anyOf: [objectWithEncodedArray, { type: "null" }] } },
					required: ["payload"],
				},
			},
			args: { payload: '{"items":"[1,2]"}' },
		},
		{
			id: "one-of",
			tool: {
				name: "one-of",
				parameters: {
					type: "object",
					properties: { payload: { oneOf: [objectWithEncodedArray, { type: "null" }] } },
					required: ["payload"],
				},
			},
			args: { payload: '{"items":"[1,2]"}' },
		},
		{
			id: "all-of",
			tool: {
				name: "all-of",
				parameters: {
					type: "object",
					properties: { payload: { allOf: [objectWithEncodedArray] } },
					required: ["payload"],
				},
			},
			args: { payload: '{"items":"[1,2]"}' },
		},
		{
			id: "additional-properties",
			tool: {
				name: "additional-properties",
				parameters: {
					type: "object",
					additionalProperties: { type: "array", items: { type: "number" } },
				},
			},
			args: { dynamic: '[1,"2"]' },
		},
		{
			id: "tuple-items",
			tool: {
				name: "tuple-items",
				parameters: {
					type: "array",
					items: [objectWithEncodedArray, { type: "array", items: { type: "number" } }],
				},
			},
			args: ['{"items":"[1,2]"}', '[3,"4"]'],
		},
		{
			id: "local-ref",
			tool: {
				name: "local-ref",
				parameters: {
					type: "object",
					properties: { payload: { $ref: "#/$defs/payload" } },
					required: ["payload"],
					$defs: { payload: objectWithEncodedArray },
				},
			},
			args: { payload: { items: '[1,"2"]' } },
		},
		{
			id: "pattern-properties",
			tool: {
				name: "pattern-properties",
				parameters: {
					type: "object",
					patternProperties: { "^x-": { type: "array", items: { type: "number" } } },
				},
			},
			args: { "x-values": '[1,"2"]' },
		},
		{
			id: "string-accepting-union",
			tool: {
				name: "string-accepting-union",
				parameters: {
					type: "object",
					properties: { payload: { anyOf: [{ type: "array", items: { type: "number" } }, { type: "string" }] } },
					required: ["payload"],
				},
			},
			args: { payload: "[1,2]" },
		},
	],
} satisfies ParityCase
