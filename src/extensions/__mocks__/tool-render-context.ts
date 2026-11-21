import type { ToolRenderContext } from "../tool-rendering.js"
import { keybindingHints } from "./keybinding-hints.js"

export function createToolRenderContext(overrides: Partial<ToolRenderContext> = {}): ToolRenderContext {
	return {
		...keybindingHints,
		args: {},
		toolCallId: "test-tool-call",
		invalidate: () => {},
		lastComponent: undefined,
		state: {},
		cwd: process.cwd(),
		executionStarted: false,
		argsComplete: true,
		isPartial: false,
		expanded: false,
		showImages: true,
		isError: false,
		durationMs: undefined,
		outputPad: 0,
		...overrides,
	}
}
