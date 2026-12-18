import { describe, expect, it } from "vitest"
import { parseSyncArgs } from "./args.js"

describe("parseSyncArgs", () => {
	const required = "--workspace w-1 --source ./src --target /home/sandbox/project/src"

	it("parses a full up command with all required flags", () => {
		expect(parseSyncArgs(`up ${required}`)).toEqual({
			direction: "up",
			workspace: "w-1",
			source: "./src",
			target: "/home/sandbox/project/src",
			exclude: [],
			includeIgnored: false,
			delete: false,
			dryRun: false,
		})
	})

	it("parses a full down command (source is remote, target is local)", () => {
		expect(parseSyncArgs("down --workspace w-1 --source ~/project/dist/ --target ./dist/")).toMatchObject({
			direction: "down",
			workspace: "w-1",
			source: "~/project/dist/",
			target: "./dist/",
		})
	})

	it("reads --exclude (repeatable), --include-ignored, --delete, --dry-run", () => {
		expect(
			parseSyncArgs(`down ${required} --exclude '*.tmp' --exclude logs/ --include-ignored --delete --dry-run`),
		).toMatchObject({
			direction: "down",
			exclude: ["'*.tmp'", "logs/"],
			includeIgnored: true,
			delete: true,
			dryRun: true,
		})
	})

	it("--no-delete overrides a preceding --delete", () => {
		expect(parseSyncArgs(`up ${required} --delete --no-delete`).delete).toBe(false)
	})

	it("accepts flags in any order", () => {
		const args = parseSyncArgs("--source ./a --workspace w-1 --target /b up")
		expect(args).toMatchObject({ direction: "up", workspace: "w-1", source: "./a", target: "/b" })
	})

	it("supports --flag=value form", () => {
		expect(parseSyncArgs("up --workspace=w-1 --source=./a --target=/b")).toMatchObject({
			workspace: "w-1",
			source: "./a",
			target: "/b",
		})
	})

	it("rejects missing direction", () => {
		expect(() => parseSyncArgs(required)).toThrow(/Missing direction/)
	})

	it("rejects an invalid direction", () => {
		expect(() => parseSyncArgs(`sideways ${required}`)).toThrow(/Direction must be "up" or "down"/)
	})

	it("rejects extra positional arguments", () => {
		expect(() => parseSyncArgs(`up down ${required}`)).toThrow(/Unexpected positional/)
		expect(() => parseSyncArgs(`up README.md ${required}`)).toThrow(/Unexpected positional/)
	})

	it("rejects missing --workspace / --source / --target", () => {
		expect(() => parseSyncArgs("up --source ./a --target /b")).toThrow(/--workspace/)
		expect(() => parseSyncArgs("up --workspace w --target /b")).toThrow(/--source/)
		expect(() => parseSyncArgs("up --workspace w --source ./a")).toThrow(/--target/)
		expect(() => parseSyncArgs("up")).toThrow(/--workspace.*--source.*--target/)
	})

	it("rejects the removed --path flag", () => {
		expect(() => parseSyncArgs(`up ${required} --path src/foo.ts`)).toThrow(/Unknown flag/)
	})

	it("rejects unknown flags", () => {
		expect(() => parseSyncArgs(`up ${required} --bogus`)).toThrow(/Unknown flag/)
	})

	it("rejects --workspace / --source / --target without a value", () => {
		expect(() => parseSyncArgs("up --workspace")).toThrow(/--workspace requires a value/)
		expect(() => parseSyncArgs("up --source --target /b --workspace w")).toThrow(/--source requires a value/)
		expect(() => parseSyncArgs("up --workspace=")).toThrow(/non-empty/)
	})

	it("rejects --exclude without a value", () => {
		expect(() => parseSyncArgs(`up ${required} --exclude`)).toThrow(/requires a glob/)
	})
})
