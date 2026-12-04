import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { describe, expect, it } from "vitest"
import { classifyHooks, compareHooks, type Hook, scanHooks } from "./hooks.ts"

function files(entries: Record<string, string>): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-hooks-"))
	for (const [rel, text] of Object.entries(entries)) {
		mkdirSync(dirname(join(dir, rel)), { recursive: true })
		writeFileSync(join(dir, rel), text)
	}
	return dir
}

const scan = (source: string, extra = {}) => scanHooks(files({ "src/a.ts": source }), extra)
const names = (hooks: Hook[]) => hooks.map((h) => `${h.className}.${h.member}`)

describe("scanHooks", () => {
	it("finds members reached through a prototype variable, a cast and a direct assignment", () => {
		const { hooks, problems } = scan(`
import { AgentSession, InteractiveMode as Mode } from "@earendil-works/pi-coding-agent"
import { Container } from "@earendil-works/pi-tui"
const FLAG = Symbol()
const proto = Container.prototype as any
if (!proto[FLAG]) { const original = proto.render; proto.render = function () { return original.call(this) } }
;(AgentSession as any).prototype.exportToHtml = () => {}
const mode = Mode.prototype as unknown as { uncaughtCrash(): void }
mode.uncaughtCrash()
`)
		expect(problems).toEqual([])
		expect(names(hooks)).toEqual(["AgentSession.exportToHtml", "Container.render", "InteractiveMode.uncaughtCrash"])
		expect(hooks.find((h) => h.className === "Container")).toMatchObject({
			pkg: "@earendil-works/pi-tui",
			files: ["src/a.ts"],
		})
	})

	it("follows a class given as a default parameter or a fallback, and a prototype passed to a local function", () => {
		const { hooks, problems } = scan(`
import { AgentSession, ExtensionRunner, UserMessageComponent } from "@earendil-works/pi-coding-agent"
export function install(cls: any = AgentSession as unknown as any, o: any = {}) {
	const p = cls.prototype
	p._emit = () => {}
	const runner = o.runner ?? (ExtensionRunner as any)
	runner.prototype.createContext()
}
function wrap(target: any) { target.render = () => [] }
wrap(UserMessageComponent.prototype)
`)
		expect(problems).toEqual([])
		expect(names(hooks)).toEqual(["AgentSession._emit", "ExtensionRunner.createContext", "UserMessageComponent.render"])
	})

	it("follows a class handed through a local helper that checks and returns it", () => {
		const { hooks, problems } = scan(`
import { AssistantMessageComponent as Imported } from "@earendil-works/pi-coding-agent"
function checked(value: unknown) { const p = (value as any).prototype; return value as any }
const Component = checked(Imported)
const proto = Component.prototype
proto.setHideThinkingBlock = () => {}
`)
		expect(problems).toEqual([])
		expect(names(hooks)).toEqual(["AssistantMessageComponent.setHideThinkingBlock"])
	})

	it("keeps same-named prototype variables of different functions apart", () => {
		const { hooks } = scan(`
import { Container, Text } from "@earendil-works/pi-tui"
function a() { const proto = Container.prototype as any; proto.addChild = 1 }
function b() { const proto = Text.prototype as any; proto.render = 1 }
`)
		expect(names(hooks)).toEqual(["Container.addChild", "Text.render"])
	})

	it("follows a prototype obtained by destructuring a Pi class", () => {
		const { hooks, problems } = scan(`
import { Container } from "@earendil-works/pi-tui"
const { prototype: proto } = Container
proto.render = () => []
`)
		expect(problems).toEqual([])
		expect(names(hooks)).toEqual(["Container.render"])
	})

	it("ignores classes that are not Pi's and kimchi's own markers", () => {
		const { hooks, problems } = scan(`
import { ServerResponse } from "node:http"
import { AgentSession } from "@earendil-works/pi-coding-agent"
ServerResponse.prototype.end = () => {}
AgentSession.prototype._kimchiMarker = true
Object.prototype.hasOwnProperty.call({}, "x")
`)
		expect(names(hooks)).toEqual([])
		expect(problems).toEqual([])
	})
})

describe("scanHooks problems", () => {
	const escaping = `
import { UserMessageComponent } from "@earendil-works/pi-coding-agent"
const list = [[UserMessageComponent.prototype, "user"]]
`
	it("reports a prototype it cannot follow", () => {
		expect(scan(escaping).problems).toEqual([
			"src/a.ts:3 UserMessageComponent.prototype is used in a way the scan cannot follow; list its members in hooks-extra.json",
		])
	})

	it("reports a prototype whose class it cannot identify in a file that imports Pi classes", () => {
		const { problems } = scan(`
import { Container } from "@earendil-works/pi-tui"
const table = { c: Container }
table.c.prototype.render = () => []
`)
		expect(problems).toEqual([
			"src/a.ts:4 cannot tell which class table.c.prototype belongs to; list its members in hooks-extra.json",
		])
	})

	it("reports a destructured prototype whose class it cannot identify", () => {
		const { problems } = scan(`
import { Container } from "@earendil-works/pi-tui"
const { prototype: proto } = getPiClass()
proto.render = () => []
`)
		expect(problems).toEqual([
			"src/a.ts:3 cannot tell which class proto belongs to; list its members in hooks-extra.json",
		])
	})

	it("reports a prototype variable passed to a member-call function", () => {
		const { problems } = scan(`
import { Container } from "@earendil-works/pi-tui"
const proto = Container.prototype as any
Object.defineProperty(proto, "render", { value: () => [] })
`)
		expect(problems).toEqual([
			"src/a.ts:4 Container.prototype is used in a way the scan cannot follow; list its members in hooks-extra.json",
		])
	})

	it("accepts that prototype once its members are listed", () => {
		const { hooks, problems } = scan(escaping, { "src/a.ts": { UserMessageComponent: ["render"] } })
		expect(problems).toEqual([])
		expect(names(hooks)).toEqual(["UserMessageComponent.render"])
	})

	it("reports a listed entry the file no longer uses", () => {
		expect(scan("export {}", { "src/a.ts": { UserMessageComponent: ["render"] } }).problems).toEqual([
			"hooks-extra.json lists UserMessageComponent in src/a.ts, which no longer uses its prototype that way",
		])
	})
})

const pkg = (over: Record<string, string> = {}) =>
	files({
		"package.json": JSON.stringify({ name: "p" }),
		"dist/c.js": `
export class Container { children = []; render(w) { return this.children } // note
  other() { return 1 } }
`,
		"dist/c.d.ts": "export declare class Container { render(w: number): string[]; other(): number }",
		"dist/s.js": `import { Container } from "./c.js"
export class Tool extends Container { constructor() { super(); this._state = 0 } own() {} }`,
		...over,
	})
const hook = (className: string, member: string): Hook => ({
	pkg: "p",
	className,
	member,
	files: ["src/a.ts"],
})
const compare = (hooks: Hook[], target: string) =>
	compareHooks(hooks, [pkg()], [target]).map((h) => `${h.className}.${h.member} ${h.status}`)

describe("compareHooks", () => {
	it("separates identical members from changed bodies, ignoring comments and layout", () => {
		const target = pkg({
			"dist/c.js":
				"export class Container { children = []\n render(w) {\n return this.children }\n other() { return 2 } }",
		})
		expect(compare([hook("Container", "render"), hook("Container", "other")], target)).toEqual([
			"Container.render identical",
			"Container.other changed",
		])
	})

	it("sees a changed return type and a changed inherited member", () => {
		const types = pkg({
			"dist/c.d.ts": "export declare class Container { render(w: number): readonly string[]; other(): number }",
		})
		expect(compare([hook("Container", "render"), hook("Tool", "render")], types)).toEqual([
			"Container.render changed",
			"Tool.render changed",
		])
	})

	it("reports a parameter-only rename for a human decision", () => {
		const target = pkg({
			"dist/c.js":
				"export class Container { children = []; render(width) { return this.children } other() { return 1 } }",
		})
		expect(compare([hook("Container", "render")], target)).toEqual(["Container.render changed"])
	})

	it("keeps same-named classes from separate packages apart", () => {
		const a = { ...hook("Container", "render"), pkg: "a" }
		const b = { ...hook("Container", "render"), pkg: "b" }
		const packageA = pkg({ "package.json": JSON.stringify({ name: "a" }) })
		const packageB = pkg({ "package.json": JSON.stringify({ name: "b" }) })
		const targetA = pkg({ "package.json": JSON.stringify({ name: "a" }) })
		const targetB = pkg({
			"package.json": JSON.stringify({ name: "b" }),
			"dist/c.js": "export class Container { render(w) { return [] } other() { return 1 } }",
		})

		expect(compareHooks([a, b], [packageA, packageB], [targetA, targetB])).toMatchObject([
			{ pkg: "a", status: "identical" },
			{ pkg: "b", status: "changed" },
		])
	})

	it("follows an inherited member into its declaring package", () => {
		const widget = { ...hook("Widget", "render"), pkg: "@earendil-works/a" }
		const widgetSource = `import { Base } from "@earendil-works/b"
export class Widget extends Base { own() {} }`
		const packageA = files({
			"package.json": JSON.stringify({ name: "@earendil-works/a" }),
			"dist/widget.js": widgetSource,
		})
		const packageB = (body: number) =>
			files({
				"package.json": JSON.stringify({ name: "@earendil-works/b" }),
				"dist/base.js": `export class Base { render() { return ${body} } }`,
			})

		expect(compareHooks([widget], [packageA, packageB(1)], [packageA, packageB(2)])).toMatchObject([
			{ pkg: "@earendil-works/a", status: "changed" },
		])
	})

	it("reports removed members and classes, fields included, and leaves out members kimchi adds itself", () => {
		const target = pkg({ "dist/s.js": "export class Tool { own() {} }" })
		expect(
			compare(
				[hook("Tool", "_state"), hook("Tool", "render"), hook("Tool", "own"), hook("Tool", "inlineCompact")],
				target,
			),
		).toEqual(["Tool._state missing", "Tool.render missing", "Tool.own identical"])
	})
})

describe("compareHooks problems", () => {
	it("reports a hooked class absent from the pinned package as a gate problem", () => {
		expect(compareHooks([hook("Nope", "x")], [pkg()], [pkg()])).toEqual([
			{
				...hook("Nope", "x"),
				status: "unknown",
				problem: "Nope is not a class in the pinned Pi packages",
			},
		])
	})
})

describe("classifyHooks", () => {
	const changed = { ...hook("Container", "render"), status: "changed" as const }
	const repo = files({ "r.test.ts": "" })
	const range = { from: "1.3.0", to: "1.6.0" }

	it("asks nothing about identical members and accepts a tested decision for this target", () => {
		const out = classifyHooks(
			[{ ...hook("Tool", "own"), status: "identical" as const }, changed],
			{ "Container.render": { decision: "affects", reason: "r", provenBy: "r.test.ts", since: "1.6.0" } },
			repo,
			range,
		)
		expect(out.map((h) => h.problem)).toEqual([undefined, undefined])
	})

	it("rejects missing, old and untested decisions", () => {
		const problem = (d?: object) =>
			classifyHooks([changed], d ? ({ "Container.render": d } as never) : {}, repo, range)[0].problem
		expect(problem()).toBe("no decision in hooks-policy.json")
		expect(problem({ decision: "no-impact", reason: "r", since: "1.4.0" })).toBe(
			"decided for 1.4.0, decide again for 1.6.0",
		)
		expect(problem({ decision: "affects", reason: "r", since: "1.6.0" })).toBe(
			"affects kimchi but names no provenBy test",
		)
	})
})

describe("this repo", () => {
	it("has no Pi hook the scan cannot follow", () => {
		const extra = JSON.parse(readFileSync(join(import.meta.dirname, "hooks-extra.json"), "utf8"))
		const { hooks, problems } = scanHooks(join(import.meta.dirname, "../.."), extra)
		expect(problems).toEqual([])
		expect(names(hooks)).toContain("Container.render")
	})
})
