import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { isBridgeScriptInvocation } from "./bridge-script-guard.js"

const bridgeDir = join("/", "home", "user", ".local", "share", "kimchi-bridge")
const releaseScript = join(bridgeDir, "releases", "v0.1.0-rc.24", "lib", "kimchi-bridge.mjs")
const currentScript = join(bridgeDir, "current.mjs")

describe("isBridgeScriptInvocation", () => {
	it.each([
		["a release script", releaseScript],
		["the current script", currentScript],
		[
			"a release script under a custom prefix",
			join("/", "opt", "kb", "releases", "v0.1.0-rc.24", "lib", "kimchi-bridge.mjs"),
		],
		[
			"a release script under a resolved prefix",
			join("/", "data", "real-name", "releases", "v1", "lib", "kimchi-bridge.mjs"),
		],
	])("matches %s followed by gateway run", (_name, scriptPath) => {
		expect(isBridgeScriptInvocation([scriptPath, "gateway", "run"])).toBe(true)
	})

	it.each([
		["no arguments", []],
		["a relative script path", [join(".local", "share", "kimchi-bridge", "current.mjs")]],
		["another .mjs file", [join(bridgeDir, "other.mjs")]],
		["a script outside the bridge directory", [join("/", "tmp", "kimchi-bridge.mjs")]],
		["a prompt that merely mentions the path", [`Explain what ${releaseScript} does`]],
		["a path following the print flag", ["-p", releaseScript]],
		["a custom-prefix script without the release layout", [join("/", "opt", "kb", "lib", "kimchi-bridge.mjs")]],
		["a custom-prefix script outside lib", [join("/", "opt", "kb", "releases", "v1", "kimchi-bridge.mjs")]],
		["another script in the release layout", [join("/", "opt", "kb", "releases", "v1", "lib", "other.mjs")]],
		["a relative release script path", [join("releases", "v1", "lib", "kimchi-bridge.mjs")]],
	])("does not match %s", (_name, args) => {
		expect(isBridgeScriptInvocation(args)).toBe(false)
	})
})
