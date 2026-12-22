import { describe, expect, it } from "vitest"
import {
	filterPackagesForRemote,
	formatLocalPackagesShortNotice,
	formatLocalPackagesWarning,
	isKimchictlSource,
	isLocalPackageSource,
} from "./local-packages.js"

describe("isLocalPackageSource", () => {
	it.each(["/Users/me/pkg", "./pkg", "../pkg", "my-package", "file:///Users/me/pkg"])("treats %s as local", (source) =>
		expect(isLocalPackageSource(source)).toBe(true))

	it.each([
		"npm:pkg",
		"git:https://example.com/pkg",
		"github:acme/pkg",
		"http://example.com/pkg",
		"https://example.com/pkg",
		"ssh://host/pkg",
		"builtin:core",
	])("treats %s as non-local", (source) => expect(isLocalPackageSource(source)).toBe(false))

	it("ignores surrounding whitespace like upstream", () => {
		expect(isLocalPackageSource("  npm:pkg")).toBe(false)
	})
})

describe("isKimchictlSource", () => {
	it.each([
		"npm:@kimchi-dev/kimchictl",
		"npm:@kimchi-dev/kimchictl@0.0.30",
		"npm:@kimchi-dev/kimchictl@latest",
	])("matches %s", (source) => expect(isKimchictlSource(source)).toBe(true))

	it.each([
		"npm:@kimchi-dev/kimchictl-extra",
		"npm:kimchictl",
		"npm:@kimchi-dev/kimchi-workflows",
		"./kimchictl",
	])("does not match %s", (source) => expect(isKimchictlSource(source)).toBe(false))
})

describe("filterPackagesForRemote", () => {
	it("removes kimchictl in string and object form without reporting it", () => {
		const result = filterPackagesForRemote({
			packages: ["npm:@kimchi-dev/kimchictl@1.0.0", { source: "npm:@kimchi-dev/kimchictl" }, "npm:other"],
		})
		expect(result.settings.packages).toEqual(["npm:other"])
		expect(result.localSources).toEqual([])
		expect(result.changed).toBe(true)
	})

	it("removes kimchictl and local packages together, reporting only the local ones", () => {
		const result = filterPackagesForRemote({ packages: ["./a", "npm:@kimchi-dev/kimchictl", "npm:other", "/b"] })
		expect(result.settings.packages).toEqual(["npm:other"])
		expect(result.localSources).toEqual(["./a", "/b"])
		expect(result.changed).toBe(true)
	})

	it("keeps kimchictl-extra", () => {
		const result = filterPackagesForRemote({ packages: ["npm:@kimchi-dev/kimchictl-extra"] })
		expect(result.changed).toBe(false)
		expect(result.settings.packages).toEqual(["npm:@kimchi-dev/kimchictl-extra"])
	})

	it("returns changed false when nothing is removed", () => {
		const settings = { packages: ["npm:a", { source: "git:b", extra: 1 }] }
		const result = filterPackagesForRemote(settings)
		expect(result).toEqual({ settings, localSources: [], changed: false })
	})

	it("removes string and object local entries, keeping order, options and unrelated settings", () => {
		const input = {
			theme: "dark",
			extensions: ["./local-ext"],
			packages: [
				"npm:first",
				"./one",
				{ source: "/two", skills: [] },
				{ source: "git:keep", skills: ["x"] },
				"my-package",
				"file:///Users/me/three",
				"npm:last",
			],
		}
		const snapshot = structuredClone(input)
		const result = filterPackagesForRemote(input)
		expect(result.localSources).toEqual(["./one", "/two", "my-package", "file:///Users/me/three"])
		expect(result.settings).toEqual({
			theme: "dark",
			extensions: ["./local-ext"],
			packages: ["npm:first", { source: "git:keep", skills: ["x"] }, "npm:last"],
		})
		expect(result.changed).toBe(true)
		expect(input).toEqual(snapshot)
	})

	it("returns an empty packages array when all are local", () => {
		const result = filterPackagesForRemote({ packages: ["./a", { source: "/b" }] })
		expect(result.settings.packages).toEqual([])
		expect(result.localSources).toEqual(["./a", "/b"])
	})

	it.each([
		["missing", {}],
		["empty", { packages: [] }],
		["a string", { packages: "./local" }],
		["an object", { packages: { source: "./local" } }],
	])("preserves %s packages", (_name, settings) => {
		const result = filterPackagesForRemote(settings)
		expect(result).toEqual({ settings, localSources: [], changed: false })
	})

	it("preserves null entries and entries without a string source", () => {
		const packages = [null, { source: 5 }, { name: "x" }, 7, ["./nested"]]
		const result = filterPackagesForRemote({ packages })
		expect(result.settings.packages).toEqual(packages)
		expect(result.localSources).toEqual([])
		expect(result.changed).toBe(false)
	})
})

describe("formatLocalPackagesWarning", () => {
	it("formats one package", () => {
		expect(formatLocalPackagesWarning(["/Users/me/my-package"])).toBe(
			[
				"Local package not copied to this workspace:",
				"  /Users/me/my-package",
				"",
				"Kimchi will not load this package from the copied settings. Your local settings.json is unchanged.",
				"Use an npm:/git: source, or install and configure the package in the workspace.",
			].join("\n"),
		)
	})

	it("formats several packages in order", () => {
		expect(formatLocalPackagesWarning(["/Users/me/my-package", "./packages/team-tools"])).toBe(
			[
				"Local packages not copied to this workspace:",
				"  /Users/me/my-package",
				"  ./packages/team-tools",
				"",
				"Kimchi will not load these packages from the copied settings. Your local settings.json is unchanged.",
				"Use npm:/git: sources, or install and configure the packages in the workspace.",
			].join("\n"),
		)
	})
})

describe("formatLocalPackagesShortNotice", () => {
	it("uses plural grammar and short labels, resolving file: URLs", () => {
		expect(formatLocalPackagesShortNotice(["./packages/team-tools", "file:///Users/me/my-package"])).toBe(
			"2 local packages not copied: team-tools, my-package. Leave to see details.",
		)
	})

	it("uses singular grammar", () => {
		expect(formatLocalPackagesShortNotice(["/Users/me/my-package/"])).toBe(
			"1 local package not copied: my-package. Leave to see details.",
		)
	})
})
