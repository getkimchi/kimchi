// Throws from an ordinary handler so the process continues and reporting can deduplicate it.

export default (pi) => {
	pi.on("before_agent_start", () => {
		throw new Error("privateE2eExtensionSeed-91c642")
	})
}
