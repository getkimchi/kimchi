import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { startConsoleLineCapture } from "./console-lines.js"
import { installCrashHooks } from "./crash-hooks.js"
import { SENTRY_DSN } from "./dsn.js"
import { createReportingGate } from "./gate.js"
import { disableReporting, initReporting, type ReportingOptions } from "./report.js"
import { createSentryDestination } from "./sentry.js"
import { startReporting } from "./start.js"

vi.mock("./console-lines.js", () => ({ startConsoleLineCapture: vi.fn() }))
vi.mock("./crash-hooks.js", () => ({ installCrashHooks: vi.fn() }))
vi.mock("./gate.js", () => ({ createReportingGate: vi.fn() }))
vi.mock("./report.js", () => ({ disableReporting: vi.fn(), initReporting: vi.fn() }))
vi.mock("./sentry.js", () => ({ createSentryDestination: vi.fn() }))

const directories: string[] = []

function temporaryDirectory(): string {
	const directory = mkdtempSync(join(tmpdir(), "reporting-start-"))
	directories.push(directory)
	return directory
}

function options(version: string) {
	return { runMode: "tui" as const, version, clientName: () => "test-client" }
}

beforeEach(() => {
	createReportingGateMock.mockReturnValue({
		state: () => "allowed",
		userReportState: () => "allowed",
		revision: () => 1,
		account: () => "AccountA",
		policyKnown: () => true,
		onChange: () => () => {},
		dispose: () => {},
	})
	createSentryDestinationMock.mockReturnValue({
		send() {},
		sendFeedback: async () => "sent" as const,
		flush: async () => true,
		inFlightRequests: () => 0,
	})
})

const createReportingGateMock = vi.mocked(createReportingGate)
const startConsoleLineCaptureMock = vi.mocked(startConsoleLineCapture)
const createSentryDestinationMock = vi.mocked(createSentryDestination)
const initReportingMock = vi.mocked(initReporting)

afterEach(() => {
	vi.unstubAllEnvs()
	vi.clearAllMocks()
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe("reporting startup", () => {
	it("has no DSN in a source run or a build without the build-time variable", () => {
		// Source runs and binaries built without KIMCHI_SENTRY_DSN have no embedded DSN.
		expect(SENTRY_DSN).toBeUndefined()
		startReporting(options("1.2.3"))
		expect(initReportingMock).not.toHaveBeenCalled()
		expect(startConsoleLineCaptureMock).not.toHaveBeenCalled()
		expect(vi.mocked(disableReporting)).toHaveBeenCalled()
		expect(vi.mocked(installCrashHooks)).toHaveBeenCalledWith({ interactiveMode: undefined })
	})

	it("ignores a DSN supplied through the run-time environment", async () => {
		vi.stubEnv("KIMCHI_SENTRY_DSN", "https://0123456789abcdef@o1.ingest.example.com/42")
		vi.resetModules()
		const { SENTRY_DSN: sourceDsn } = await import("./dsn.js")
		expect(sourceDsn).toBeUndefined()
	})

	it.each(["0.0.0", "dev", "not-a-version"])("keeps version %s dark without a sink", (version) => {
		startReporting(options(version))
		expect(initReportingMock).not.toHaveBeenCalled()
	})

	it("ignores the sink outside a test harness", () => {
		vi.stubEnv("VITEST", undefined)
		vi.stubEnv("KIMCHI_TEST_HARNESS", undefined)
		vi.stubEnv("KIMCHI_E2E_REPORT_SINK", join(temporaryDirectory(), "reports.ndjson"))
		startReporting(options("dev"))
		expect(initReportingMock).not.toHaveBeenCalled()
		expect(vi.mocked(disableReporting)).toHaveBeenCalled()
	})

	it("allows every channel with a test sink and uses the placeholder DSN", async () => {
		vi.stubEnv("KIMCHI_TEST_HARNESS", "1")
		const sinkPath = join(temporaryDirectory(), "reports.ndjson")
		vi.stubEnv("KIMCHI_E2E_REPORT_SINK", sinkPath)
		startReporting(options("dev"))
		expect(initReportingMock).toHaveBeenCalledTimes(1)
		expect(startConsoleLineCaptureMock).toHaveBeenCalledTimes(1)
		const reporting = initReportingMock.mock.calls[0][0] as ReportingOptions
		expect(reporting).toMatchObject({
			release: "dev",
			channel: "dev",
			runCountsDir: expect.stringMatching(/report-runs$/),
		})
		expect(reporting.facts()).toMatchObject({ version: "dev", channel: "dev", runMode: "tui" })
		await reporting.loadDestination(() => true)
		expect(createSentryDestinationMock).toHaveBeenCalledWith(
			expect.objectContaining({ dsn: "http://public@localhost/1", environment: "dev", sinkPath }),
		)
		expect(vi.mocked(installCrashHooks)).toHaveBeenCalledWith({ interactiveMode: undefined })
	})

	it("enables one background sender by default and none for a sender run", () => {
		vi.stubEnv("KIMCHI_TEST_HARNESS", "1")
		vi.stubEnv("KIMCHI_E2E_REPORT_SINK", join(temporaryDirectory(), "reports.ndjson"))

		startReporting(options("dev"))
		const ordinary = initReportingMock.mock.calls[0][0] as ReportingOptions
		expect(ordinary.startSender).toEqual(expect.any(Function))

		startReporting({ ...options("dev"), backgroundSender: false })
		const sender = initReportingMock.mock.calls[1][0] as ReportingOptions
		expect(sender).not.toHaveProperty("startSender")
	})

	it("passes the interactive class to the crash hooks", () => {
		vi.stubEnv("KIMCHI_TEST_HARNESS", "1")
		vi.stubEnv("KIMCHI_E2E_REPORT_SINK", join(temporaryDirectory(), "reports.ndjson"))
		class FakeInteractiveMode {}

		startReporting({ ...options("dev"), interactiveMode: FakeInteractiveMode })

		expect(vi.mocked(installCrashHooks)).toHaveBeenCalledWith({ interactiveMode: FakeInteractiveMode })
	})

	it("adds only a valid subcommand to process facts", () => {
		vi.stubEnv("KIMCHI_TEST_HARNESS", "1")
		vi.stubEnv("KIMCHI_E2E_REPORT_SINK", join(temporaryDirectory(), "reports.ndjson"))
		const startFacts = (command?: string) => {
			startReporting({
				...options("dev"),
				runMode: "command",
				...(command !== undefined ? { command } : {}),
			})
			const calls = initReportingMock.mock.calls
			return (calls[calls.length - 1][0] as ReportingOptions).facts()
		}

		expect(startFacts("login")).toMatchObject({ runMode: "command", command: "login" })
		expect(startFacts("Login")).not.toHaveProperty("command")
		expect(startFacts()).not.toHaveProperty("command")
	})

	it("creates no pending directory in a dark build", () => {
		const agentDirectory = temporaryDirectory()
		vi.stubEnv("KIMCHI_CODING_AGENT_DIR", agentDirectory)
		startReporting(options("0.0.0"))
		expect(existsSync(join(agentDirectory, "pending-reports"))).toBe(false)
	})
})
