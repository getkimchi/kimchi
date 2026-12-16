// Test extension that crashes fatally after session start, in the mode selected by the test.

export default (pi) => {
	pi.on("session_start", async () => {
		setTimeout(() => {
			const error = new Error("privateE2eCrashSeed-23b815")
			if (process.env.KIMCHI_E2E_CRASH_MODE === "rejection") Promise.reject(error)
			else throw error
		}, 100)
	})
}
