// Test extension that crashes fatally after session start, in the mode selected by the test.
// The crash must happen after the session/new request that started the session is answered;
// a slow machine can take longer than 100 ms to answer it.

export default (pi) => {
	pi.on("session_start", async () => {
		setTimeout(() => {
			const error = new Error("privateE2eCrashSeed-23b815")
			if (process.env.KIMCHI_E2E_CRASH_MODE === "broken-pipe-rejection") {
				Promise.reject(Object.assign(new Error("privateE2eCrashSeed-23b815"), { code: "ECONNRESET" }))
			} else if (process.env.KIMCHI_E2E_CRASH_MODE === "rejection") Promise.reject(error)
			else throw error
		}, 1500)
	})
}
