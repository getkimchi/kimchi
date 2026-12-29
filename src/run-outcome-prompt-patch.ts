import type { AgentSession } from "@earendil-works/pi-coding-agent"

export function observeAgentSessionPrompts(
	proto: Pick<AgentSession, "prompt">,
	onPrompt: (session: AgentSession) => void,
): void {
	const original = proto.prompt
	const wrapped: AgentSession["prompt"] = function (this: AgentSession, text, options) {
		onPrompt(this)
		return original.call(this, text, options)
	}
	proto.prompt = wrapped
}
