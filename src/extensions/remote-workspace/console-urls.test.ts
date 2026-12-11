import { afterEach, describe, expect, it, vi } from "vitest"
import { consoleSecretsUrl, consoleTemplatesNewUrl, consoleWorkspacesUrl } from "./console-urls.js"

afterEach(() => {
	vi.unstubAllEnvs()
})

describe("console URLs", () => {
	it("builds each page from the web app URL with the org", () => {
		vi.stubEnv("KIMCHI_WEB_APP_URL", "https://console.example.com")
		expect(consoleWorkspacesUrl("org-1")).toBe("https://console.example.com/workspaces?org=org-1")
		expect(consoleTemplatesNewUrl("org-1")).toBe("https://console.example.com/workspace-templates/new?org=org-1")
		expect(consoleSecretsUrl("org-1")).toBe("https://console.example.com/secrets?org=org-1")
	})

	it("encodes the org id and drops a trailing slash on the base", () => {
		vi.stubEnv("KIMCHI_WEB_APP_URL", "https://console.example.com/")
		expect(consoleWorkspacesUrl("a b&c")).toBe("https://console.example.com/workspaces?org=a%20b%26c")
	})
})
