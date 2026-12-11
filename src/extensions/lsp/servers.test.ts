import { spawnSync } from "node:child_process"
import fs from "node:fs"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { resetProjectScopeTrustForTests, setProjectWorkspaceCodeAllowed } from "../../project-scope-trust.js"

// Mock fs and child_process so we control marker-file presence and binary availability
vi.mock("node:fs", () => ({
	default: {
		existsSync: vi.fn(),
		statSync: vi.fn(),
		readFileSync: vi.fn(),
		readdirSync: vi.fn(),
	},
}))

vi.mock("node:child_process", () => ({
	spawnSync: vi.fn(),
}))

import {
	detectMissingCandidates as detectMissingCandidatesWithScope,
	detectServerForPath as detectServerForPathWithScope,
	detectServers as detectServersWithScope,
	detectTrustBlockedCandidates,
	findMainRepoRoot,
	resolveTsNativeServerPath,
	resolveTsserverPath,
} from "./servers.js"

const PROJECT_SCOPE = { sessionCwd: "/project" } as const

// Existing selection cases run with an explicit trusted scope. New policy cases
// below call the production functions directly with their own scope.
function detectServers(cwd: string) {
	return detectServersWithScope(cwd, PROJECT_SCOPE)
}

function detectMissingCandidates(cwd: string) {
	return detectMissingCandidatesWithScope(cwd, PROJECT_SCOPE)
}

function detectServerForPath(filePath: string) {
	return detectServerForPathWithScope(filePath, PROJECT_SCOPE)
}

const mockExistsSync = vi.mocked(fs.existsSync)
const mockSpawnSync = vi.mocked(spawnSync)
const mockStatSync = vi.mocked(fs.statSync)
const mockReadFileSync = vi.mocked(fs.readFileSync)
const mockReaddirSync = vi.mocked(fs.readdirSync)

// Suppress Bun global so exists() uses the spawnSync path
beforeEach(() => {
	resetProjectScopeTrustForTests()
	setProjectWorkspaceCodeAllowed("/project", true)
	mockExistsSync.mockReset()
	mockSpawnSync.mockReset()
	mockStatSync.mockReset()
	mockReadFileSync.mockReset()
	mockReaddirSync.mockReset()
	// Default: no subdirectories — the bounded downward marker scan finds
	// nothing. Tests for nested-module detection override via setTree().
	mockReaddirSync.mockReturnValue([] as never)
	// biome-ignore lint/suspicious/noExplicitAny: suppress Bun global for deterministic Node-path testing
	;(globalThis as any).Bun = undefined
})

function setFiles(files: string[]) {
	mockExistsSync.mockImplementation(((p: unknown) => {
		const rel = String(p).replace(/^\/project\//, "")
		return files.includes(rel)
	}) as never)
}

/** Like setFiles, but also implements readdirSync so the bounded downward
 *  marker scan can walk the virtual directory tree derived from `files`. */
function setTree(files: string[]) {
	setFiles(files)
	mockReaddirSync.mockImplementation(((p: unknown) => {
		const rel = String(p).replace(/^\/project\/?/, "")
		const prefix = rel ? `${rel}/` : ""
		const children = new Map<string, boolean>()
		for (const f of files) {
			if (!f.startsWith(prefix)) continue
			const rest = f.slice(prefix.length)
			if (!rest) continue
			const [name, ...tail] = rest.split("/")
			if (name) children.set(name, children.get(name) || tail.length > 0)
		}
		return [...children].map(([name, isDir]) => ({
			name,
			isDirectory: () => isDir,
		}))
	}) as never)
}

function setBinaries(onPath: string[]) {
	mockSpawnSync.mockImplementation(
		(_cmd: string, args?: readonly string[]) =>
			({
				status: onPath.includes(args?.[0] ?? "") ? 0 : 1,
			}) as never,
	)
}

describe("detectServers", () => {
	it("returns only servers whose marker AND binary are present", () => {
		setFiles(["go.mod"])
		setBinaries(["gopls", "typescript-language-server"])
		expect(detectServers("/project")).toHaveLength(1)
		expect(detectServers("/project")[0].name).toBe("gopls")
	})

	it("boots gopls through its shared daemon (-remote=auto)", () => {
		setFiles(["go.mod"])
		setBinaries(["gopls"])
		const result = detectServers("/project")
		// N sessions on one repo share one gopls engine; the daemon
		// self-terminates ~60s after its last client disconnects.
		expect(result[0].args).toContain("-remote=auto")
	})

	it("returns typescript-language-server when package.json present and binary on PATH", () => {
		setFiles(["package.json"])
		setBinaries(["typescript-language-server"])
		const result = detectServers("/project")
		expect(result).toHaveLength(1)
		expect(result[0].name).toBe("typescript-language-server")
	})

	it("returns empty when binary is on PATH but no marker file exists", () => {
		setFiles([])
		setBinaries(["gopls", "typescript-language-server"])
		expect(detectServers("/project")).toHaveLength(0)
	})

	it("returns empty when marker exists but binary is NOT on PATH", () => {
		setFiles(["go.mod"])
		setBinaries([])
		expect(detectServers("/project")).toHaveLength(0)
	})

	it("activates at most one server in a polyglot root — registry order breaks exact ties", () => {
		setFiles(["go.mod", "package.json"])
		setBinaries(["gopls", "typescript-language-server"])
		// No source files resolvable in the mock (no directories) — the tie
		// falls through to registry order, where TypeScript comes first.
		const result = detectServers("/project")
		expect(result).toHaveLength(1)
		expect(result[0].name).toBe("typescript-language-server")
	})

	it("the dominant language by source-file count wins a polyglot tie", () => {
		setTree(["package.json", "pyproject.toml", "web/a.ts", "web/b.ts", "web/c.ts", "api/a.py", "api/b.py"])
		setBinaries(["typescript-language-server", "pyright-langserver"])
		const result = detectServers("/project")
		expect(result).toHaveLength(1)
		expect(result[0].name).toBe("typescript-language-server")
	})

	it("a root marker beats nested-module markers of other languages", () => {
		setTree(["package.json", "tools/proxy-helper/go.mod"])
		setBinaries(["typescript-language-server", "gopls"])
		const result = detectServers("/project")
		expect(result).toHaveLength(1)
		expect(result[0].name).toBe("typescript-language-server")
	})

	it("returns pyright when pyproject.toml present and binary on PATH", () => {
		setFiles(["pyproject.toml"])
		setBinaries(["pyright-langserver"])
		const result = detectServers("/project")
		expect(result).toHaveLength(1)
		expect(result[0].name).toBe("pyright")
	})

	it("does not return pyright in a TS-only project", () => {
		setFiles(["package.json"])
		setBinaries(["pyright-langserver", "typescript-language-server"])
		expect(detectServers("/project").find((s) => s.name === "pyright")).toBeUndefined()
	})
})

describe("detectServers — nested-module monorepos", () => {
	it("activates gopls at a repo root whose go.mod lives two levels down", () => {
		setTree(["cli/cai/go.mod"])
		setBinaries(["gopls"])
		const result = detectServers("/project")
		expect(result).toHaveLength(1)
		expect(result[0].name).toBe("gopls")
	})

	it("activates typescript-language-server at a repo root with a nested frontend/package.json", () => {
		setTree(["frontend/package.json"])
		setBinaries(["typescript-language-server"])
		const result = detectServers("/project")
		expect(result).toHaveLength(1)
		expect(result[0].name).toBe("typescript-language-server")
	})

	it("does not detect markers deeper than two levels", () => {
		setTree(["a/b/c/go.mod"])
		setBinaries(["gopls"])
		expect(detectServers("/project")).toHaveLength(0)
	})

	it("skips node_modules and dot-directories in the downward scan", () => {
		setTree(["node_modules/dep/go.mod", ".devbox/go/pkg/mod/go.mod", ".git/hooks/go.mod"])
		setBinaries(["gopls"])
		expect(detectServers("/project")).toHaveLength(0)
	})
})

describe("detectMissingCandidates", () => {
	it("returns gopls when go.mod present but gopls not on PATH", () => {
		setFiles(["go.mod"])
		setBinaries([])
		const result = detectMissingCandidates("/project")
		expect(result).toHaveLength(1)
		expect(result[0].name).toBe("gopls")
	})

	it("does NOT return typescript-language-server in a Go-only project", () => {
		setFiles(["go.mod"])
		setBinaries([])
		const result = detectMissingCandidates("/project")
		expect(result.find((s) => s.name === "typescript-language-server")).toBeUndefined()
	})

	it("returns typescript-language-server when package.json present but binary not on PATH", () => {
		setFiles(["package.json"])
		setBinaries([])
		const result = detectMissingCandidates("/project")
		expect(result).toHaveLength(1)
		expect(result[0].name).toBe("typescript-language-server")
	})

	it("returns pyright when pyproject.toml present but binary not on PATH", () => {
		setFiles(["pyproject.toml"])
		setBinaries([])
		const result = detectMissingCandidates("/project")
		expect(result).toHaveLength(1)
		expect(result[0].name).toBe("pyright")
	})

	it("returns empty when no markers are present", () => {
		setFiles([])
		setBinaries([])
		expect(detectMissingCandidates("/project")).toHaveLength(0)
	})

	it("does not return a server whose binary IS on PATH", () => {
		setFiles(["go.mod", "package.json"])
		setBinaries(["gopls"])
		const result = detectMissingCandidates("/project")
		expect(result.find((s) => s.name === "gopls")).toBeUndefined()
		expect(result.find((s) => s.name === "typescript-language-server")).toBeDefined()
	})

	it("detects marker in a parent directory (monorepo subdirectory)", () => {
		// go.mod is in /project, but cwd is /project/services/autoscaler
		setFiles(["go.mod"])
		setBinaries([])
		mockExistsSync.mockImplementation(((p: unknown) => {
			// Only /project/go.mod exists, not /project/services/autoscaler/go.mod
			return String(p) === "/project/go.mod"
		}) as never)
		const result = detectMissingCandidates("/project/services/autoscaler")
		expect(result).toHaveLength(1)
		expect(result[0].name).toBe("gopls")
	})
})

describe("findMainRepoRoot", () => {
	it("returns main repo path when .git is a file with valid gitdir line", () => {
		const cwd = "/worktree/foo"
		const dotGit = `${cwd}/.git`
		mockExistsSync.mockImplementation((p: unknown) => p === dotGit)
		mockStatSync.mockReturnValue({ isDirectory: () => false } as unknown as fs.Stats)
		mockReadFileSync.mockReturnValue("gitdir: /main-repo/.git/worktrees/foo\n")
		expect(findMainRepoRoot(cwd)).toBe("/main-repo")
	})

	it("returns undefined when .git is a directory", () => {
		const cwd = "/normal-repo"
		const dotGit = `${cwd}/.git`
		mockExistsSync.mockImplementation((p: unknown) => p === dotGit)
		mockStatSync.mockReturnValue({ isDirectory: () => true } as unknown as fs.Stats)
		expect(findMainRepoRoot(cwd)).toBeUndefined()
	})

	it("returns undefined when .git doesn't exist", () => {
		mockExistsSync.mockReturnValue(false)
		expect(findMainRepoRoot("/no-git")).toBeUndefined()
	})

	it("returns undefined when .git content doesn't match gitdir pattern", () => {
		const cwd = "/weird"
		const dotGit = `${cwd}/.git`
		mockExistsSync.mockImplementation((p: unknown) => p === dotGit)
		mockStatSync.mockReturnValue({ isDirectory: () => false } as unknown as fs.Stats)
		mockReadFileSync.mockReturnValue("this is not a gitdir file\n")
		expect(findMainRepoRoot(cwd)).toBeUndefined()
	})

	it("returns undefined when gitdir doesn't match worktrees pattern", () => {
		const cwd = "/submodule"
		const dotGit = `${cwd}/.git`
		mockExistsSync.mockImplementation((p: unknown) => p === dotGit)
		mockStatSync.mockReturnValue({ isDirectory: () => false } as unknown as fs.Stats)
		mockReadFileSync.mockReturnValue("gitdir: /other-repo/.git/modules/foo\n")
		expect(findMainRepoRoot(cwd)).toBeUndefined()
	})

	it("resolves relative gitdir paths against cwd", () => {
		const cwd = "/worktree/foo"
		const dotGit = `${cwd}/.git`
		mockExistsSync.mockImplementation((p: unknown) => p === dotGit)
		mockStatSync.mockReturnValue({ isDirectory: () => false } as unknown as fs.Stats)
		mockReadFileSync.mockReturnValue("gitdir: ../main-repo/.git/worktrees/foo\n")
		expect(findMainRepoRoot(cwd)).toBe("/worktree/main-repo")
	})
})

describe("resolveTsserverPath", () => {
	const localTsserver = "/cwd/node_modules/typescript/lib/tsserver.js"
	const mainTsserver = "/main-repo/node_modules/typescript/lib/tsserver.js"

	beforeEach(() => {
		mockStatSync.mockReturnValue({ isDirectory: () => false } as unknown as fs.Stats)
		mockReadFileSync.mockReturnValue("gitdir: /main-repo/.git/worktrees/cwd\n")
	})

	it("returns local tsserver.js when node_modules/typescript exists in cwd", () => {
		mockExistsSync.mockImplementation((p: unknown) => p === localTsserver)
		expect(resolveTsserverPath("/cwd")).toBe(localTsserver)
	})

	it("does not select main repo tsserver.js for a trusted worktree without local node_modules", () => {
		setProjectWorkspaceCodeAllowed("/cwd", true)
		const dotGit = "/cwd/.git"
		mockExistsSync.mockImplementation((p: unknown) => p === dotGit || p === mainTsserver)
		expect(resolveTsserverPath("/cwd")).toBeUndefined()
	})

	it("returns undefined when not in a worktree and no local TypeScript", () => {
		// Repository metadata cannot make another checkout's package eligible.
		mockExistsSync.mockReturnValue(false)
		expect(resolveTsserverPath("/cwd")).toBeUndefined()
	})

	it("returns undefined when .git is a directory and no local TypeScript", () => {
		const dotGit = "/cwd/.git"
		mockExistsSync.mockImplementation((p: unknown) => p === dotGit)
		mockStatSync.mockReturnValue({ isDirectory: () => true } as unknown as fs.Stats)
		expect(resolveTsserverPath("/cwd")).toBeUndefined()
	})

	it("prefers local over main repo when both exist", () => {
		const dotGit = "/cwd/.git"
		mockExistsSync.mockImplementation((p: unknown) => p === localTsserver || p === dotGit || p === mainTsserver)
		expect(resolveTsserverPath("/cwd")).toBe(localTsserver)
	})
})

describe("resolveTsNativeServerPath", () => {
	const localNativeBin = "/cwd/node_modules/typescript/bin/tsc"
	const localTsserverJs = "/cwd/node_modules/typescript/lib/tsserver.js"
	const mainNativeBin = "/main-repo/node_modules/typescript/bin/tsc"

	beforeEach(() => {
		mockStatSync.mockReturnValue({ isDirectory: () => false } as unknown as fs.Stats)
		mockReadFileSync.mockReturnValue("gitdir: /main-repo/.git/worktrees/cwd\n")
	})

	it("returns own bin/tsc when the package has no tsserver.js (TS7 signature)", () => {
		mockExistsSync.mockImplementation((p: unknown) => p === localNativeBin)
		expect(resolveTsNativeServerPath("/cwd")).toBe(localNativeBin)
	})

	it("returns own bin/tsc even when the main repo has classic TypeScript", () => {
		const mainTsserverJs = "/main-repo/node_modules/typescript/lib/tsserver.js"
		mockExistsSync.mockImplementation((p: unknown) => p === localNativeBin || p === mainTsserverJs)
		expect(resolveTsNativeServerPath("/cwd")).toBe(localNativeBin)
	})

	it("returns undefined when cwd's own package is classic even if the main repo is native", () => {
		const dotGit = "/cwd/.git"
		mockExistsSync.mockImplementation((p: unknown) => p === localTsserverJs || p === dotGit || p === mainNativeBin)
		expect(resolveTsNativeServerPath("/cwd")).toBeUndefined()
	})

	it("does not select the main-repo bin for a trusted worktree without its own typescript", () => {
		setProjectWorkspaceCodeAllowed("/cwd", true)
		const dotGit = "/cwd/.git"
		mockExistsSync.mockImplementation((p: unknown) => p === dotGit || p === mainNativeBin)
		expect(resolveTsNativeServerPath("/cwd")).toBeUndefined()
	})

	it("returns undefined when no resolvable typescript exists anywhere", () => {
		mockExistsSync.mockReturnValue(false)
		expect(resolveTsNativeServerPath("/cwd")).toBeUndefined()
	})
})

describe("TypeScript 7 native server detection", () => {
	const nativeBin = "/project/node_modules/typescript/bin/tsc"

	it("activates the native server in a TS7 workspace without typescript-language-server installed", () => {
		setFiles(["package.json", "node_modules/typescript/bin/tsc"])
		setBinaries([])
		const result = detectServers("/project")
		expect(result).toHaveLength(1)
		expect(result[0]).toMatchObject({
			name: "typescript-native",
			command: nativeBin,
			args: ["--lsp", "--stdio"],
			skipProjectLoadWait: true,
			pullDiagnostics: true,
		})
		expect(result[0].extensions).toContain("ts")
	})

	it("prefers the native server over an installed typescript-language-server in a TS7 workspace", () => {
		setFiles(["package.json", "node_modules/typescript/bin/tsc"])
		setBinaries(["typescript-language-server"])
		const result = detectServers("/project")
		expect(result).toHaveLength(1)
		expect(result[0].name).toBe("typescript-native")
	})

	it("keeps typescript-language-server in a classic TS5 workspace", () => {
		setFiles(["package.json", "node_modules/typescript/lib/tsserver.js"])
		setBinaries(["typescript-language-server"])
		const result = detectServers("/project")
		expect(result).toHaveLength(1)
		expect(result[0].name).toBe("typescript-language-server")
	})

	it("does not report TypeScript as missing when the native server is active", () => {
		setFiles(["package.json", "node_modules/typescript/bin/tsc"])
		setBinaries([])
		const result = detectMissingCandidates("/project")
		expect(result.find((s) => s.name === "typescript-language-server")).toBeUndefined()
	})
})

describe("marker walk — .git boundary", () => {
	it("stops at the first .git ancestor — markers above the repo do not bleed", () => {
		// Umbrella dir above the app repo holds an unrelated pyproject.toml.
		setFiles(["app/.git", "pyproject.toml"])
		setBinaries(["pyright-langserver"])
		expect(detectServers("/project/app/src")).toHaveLength(0)
	})

	it("finds markers at the git root itself from nested cwds", () => {
		setFiles(["app/.git", "app/package.json"])
		setBinaries(["typescript-language-server"])
		const result = detectServers("/project/app/packages/web")
		expect(result).toHaveLength(1)
		expect(result[0].name).toBe("typescript-language-server")
	})

	it("falls back to the filesystem-root walk when no .git exists above cwd", () => {
		setFiles(["pyproject.toml"])
		setBinaries(["pyright-langserver"])
		const result = detectServers("/project/app/src")
		expect(result).toHaveLength(1)
		expect(result[0].name).toBe("pyright")
	})

	it("stops the missing-candidates report at the .git boundary too", () => {
		setFiles(["app/.git", "pyproject.toml"])
		setBinaries([])
		expect(detectMissingCandidates("/project/app/src")).toHaveLength(0)
	})
})

describe("detectServerForPath — file-anchored lazy activation", () => {
	it("resolves a .py file with an ancestor pyproject.toml to pyright at the marker dir", () => {
		setFiles(["pyproject.toml"])
		setBinaries(["pyright-langserver"])
		const result = detectServerForPath("/project/src/main.py")
		expect(result).not.toBeNull()
		expect(result?.server.name).toBe("pyright")
		expect(result?.root).toBe("/project")
	})

	it("matches every pyright root marker", () => {
		setBinaries(["pyright-langserver"])
		for (const marker of ["pyproject.toml", "setup.py", "requirements.txt", "Pipfile"]) {
			setFiles([marker])
			expect(detectServerForPath("/project/src/main.py")?.server.name).toBe("pyright")
		}
	})

	it("returns null for a file in a bare scratch dir", () => {
		setFiles([])
		setBinaries(["pyright-langserver"])
		expect(detectServerForPath("/project/scratch/main.py")).toBeNull()
	})

	it("ignores sibling unrelated projects — no downward activation", () => {
		// The marker is in a SIBLING directory of the touched file, never on
		// its ancestry — only the session-start downward scan may see it.
		setFiles(["scratch/unrelated-project/pyproject.toml"])
		setBinaries(["pyright-langserver"])
		expect(detectServerForPath("/project/scratch/main.py")).toBeNull()
	})

	it("stops at the first .git ancestor — markers above the repo never leak", () => {
		setFiles(["app/.git", "pyproject.toml"])
		setBinaries(["pyright-langserver"])
		expect(detectServerForPath("/project/app/src/main.py")).toBeNull()
	})

	it("finds a marker at the git root itself", () => {
		// Markers are checked before the .git stop at the same directory.
		setFiles([".git", "pyproject.toml"])
		setBinaries(["pyright-langserver"])
		const result = detectServerForPath("/project/src/main.py")
		expect(result?.server.name).toBe("pyright")
		expect(result?.root).toBe("/project")
	})

	it("returns null on extension mismatch — .go with only Python markers", () => {
		setFiles(["pyproject.toml"])
		setBinaries(["pyright-langserver"])
		expect(detectServerForPath("/project/main.go")).toBeNull()
	})

	it("keys sibling source dirs to one root — src and tests share /project", () => {
		setFiles(["pyproject.toml"])
		setBinaries(["pyright-langserver"])
		const fromSrc = detectServerForPath("/project/src/main.py")
		const fromTests = detectServerForPath("/project/tests/test_main.py")
		expect(fromSrc?.root).toBe("/project")
		expect(fromTests?.root).toBe("/project")
	})

	it("returns null when the marker is present but the binary is missing", () => {
		setFiles(["pyproject.toml"])
		setBinaries([])
		expect(detectServerForPath("/project/src/main.py")).toBeNull()
	})

	it("re-evaluates binary availability on every call — late install activates", () => {
		setFiles(["pyproject.toml"])
		setBinaries([])
		expect(detectServerForPath("/project/src/main.py")).toBeNull()
		// The binary becomes available mid-session (npm i -g pyright); the
		// next source touch re-scans with no cached miss.
		setBinaries(["pyright-langserver"])
		expect(detectServerForPath("/project/src/main.py")?.server.name).toBe("pyright")
	})

	it("walks several ancestor hops to reach the marker", () => {
		setFiles(["pyproject.toml"])
		setBinaries(["pyright-langserver"])
		const result = detectServerForPath("/project/a/b/c/main.py")
		expect(result?.root).toBe("/project")
	})

	it("resolves .ts to the classic server in a classic workspace", () => {
		setFiles(["package.json", "node_modules/typescript/lib/tsserver.js"])
		setBinaries(["typescript-language-server"])
		const result = detectServerForPath("/project/src/app.ts")
		expect(result?.server.name).toBe("typescript-language-server")
		expect(result?.root).toBe("/project")
	})

	it("resolves .ts to the TS7 native server from the matched root's own package", () => {
		setFiles(["package.json", "node_modules/typescript/bin/tsc"])
		setBinaries([])
		const result = detectServerForPath("/project/src/app.ts")
		expect(result?.server).toMatchObject({
			name: "typescript-native",
			command: "/project/node_modules/typescript/bin/tsc",
			args: ["--lsp", "--stdio"],
		})
		expect(result?.root).toBe("/project")
	})

	it("resolves .go next to go.mod to gopls", () => {
		setFiles(["go.mod"])
		setBinaries(["gopls"])
		const result = detectServerForPath("/project/cmd/main.go")
		expect(result?.server.name).toBe("gopls")
		expect(result?.root).toBe("/project")
	})

	it("returns null for files with no server-supported extension before touching the filesystem", () => {
		setBinaries(["pyright-langserver"])
		// No marker anywhere; a .md file must not even trigger the walk.
		mockExistsSync.mockImplementation(() => {
			throw new Error("existsSync must not be called for unsupported extensions")
		})
		expect(detectServerForPath("/project/README.md")).toBeNull()
	})
})

describe("TypeScript repository containment", () => {
	const flavors = [
		["native", "node_modules/typescript/bin/tsc", "typescript-native"],
		["classic", "node_modules/typescript/lib/tsserver.js", "typescript-language-server"],
	] as const

	it.each(
		flavors,
	)("allows a project root above the session cwd in the same repository (%s)", (_flavor, compiler, name) => {
		setFiles([".git", "package.json", compiler])
		setBinaries(["typescript-language-server"])

		const result = detectServerForPathWithScope("/project/src/app.ts", { sessionCwd: "/project/src" })
		expect(result?.server.name).toBe(name)
		expect(result?.root).toBe("/project")
	})

	it.each(flavors)("allows a nested package within the session repository (%s)", (_flavor, compiler, name) => {
		setFiles([".git", "packages/web/package.json", `packages/web/${compiler}`])
		setBinaries(["typescript-language-server"])

		const result = detectServerForPathWithScope("/project/packages/web/src/app.ts", PROJECT_SCOPE)
		expect(result?.server.name).toBe(name)
		expect(result?.root).toBe("/project/packages/web")
	})

	it.each(
		flavors,
	)("rejects a disjoint sibling repository before %s compiler resolution or PATH probing", (_flavor, compiler) => {
		const siblingRoot = "/sibling"
		const siblingFiles = new Set([`${siblingRoot}/.git`, `${siblingRoot}/package.json`, `${siblingRoot}/${compiler}`])
		mockExistsSync.mockImplementation((p: unknown) => siblingFiles.has(String(p)))
		setBinaries(["typescript-language-server"])

		const siblingRepoFile = `${siblingRoot}/src/app.ts`
		expect(detectServerForPathWithScope(siblingRepoFile, PROJECT_SCOPE)).toBeNull()
		expect(mockSpawnSync).not.toHaveBeenCalled()
		expect(mockExistsSync.mock.calls.some(([p]) => String(p).includes("node_modules/typescript"))).toBe(false)
	})

	it.each(
		flavors,
	)("rejects a nested separate Git worktree or submodule before %s compiler resolution or PATH probing", (_flavor, compiler) => {
		setFiles([".git", "nested/.git", "nested/package.json", `nested/${compiler}`])
		setBinaries(["typescript-language-server"])

		expect(detectServerForPathWithScope("/project/nested/src/app.ts", PROJECT_SCOPE)).toBeNull()
		expect(mockSpawnSync).not.toHaveBeenCalled()
		expect(mockExistsSync.mock.calls.some(([p]) => String(p).includes("node_modules/typescript"))).toBe(false)
	})
})

describe("TypeScript workspace-code trust guard", () => {
	it.each([
		["native", "node_modules/typescript/bin/tsc"],
		["classic", "node_modules/typescript/lib/tsserver.js"],
	])("denied startup returns no %s config before compiler resolution or PATH probing", (_flavor, compiler) => {
		setProjectWorkspaceCodeAllowed("/project", false)
		setFiles(["package.json", compiler])
		setBinaries(["typescript-language-server"])

		expect(detectServersWithScope("/project", PROJECT_SCOPE)).toEqual([])
		expect(mockSpawnSync).not.toHaveBeenCalled()
		expect(mockExistsSync.mock.calls.some(([p]) => String(p).includes("node_modules/typescript"))).toBe(false)
	})

	it.each([
		["native", "node_modules/typescript/bin/tsc"],
		["classic", "node_modules/typescript/lib/tsserver.js"],
	])("denied missing-candidate classification does not resolve the %s compiler or probe PATH", (_flavor, compiler) => {
		setProjectWorkspaceCodeAllowed("/project", false)
		setFiles(["package.json", compiler])
		setBinaries(["typescript-language-server"])

		expect(detectMissingCandidatesWithScope("/project", PROJECT_SCOPE)).toEqual([])
		expect(mockSpawnSync).not.toHaveBeenCalled()
		expect(mockExistsSync.mock.calls.some(([p]) => String(p).includes("node_modules/typescript"))).toBe(false)
	})

	it.each([
		["native", "node_modules/typescript/bin/tsc"],
		["classic", "node_modules/typescript/lib/tsserver.js"],
	])("denied lazy %s detection returns no config before compiler resolution or PATH probing", (_flavor, compiler) => {
		setProjectWorkspaceCodeAllowed("/project", false)
		setFiles(["package.json", compiler])
		setBinaries(["typescript-language-server"])

		expect(detectServerForPathWithScope("/project/src/app.ts", PROJECT_SCOPE)).toBeNull()
		expect(mockSpawnSync).not.toHaveBeenCalled()
		expect(mockExistsSync.mock.calls.some(([p]) => String(p).includes("node_modules/typescript"))).toBe(false)
	})

	it("missing workspace-code state denies startup TypeScript selection", () => {
		resetProjectScopeTrustForTests()
		setFiles(["package.json"])
		setBinaries(["typescript-language-server"])

		expect(detectServersWithScope("/project", PROJECT_SCOPE)).toEqual([])
		expect(mockSpawnSync).not.toHaveBeenCalled()
	})

	it("other languages still select without workspace-code state", () => {
		resetProjectScopeTrustForTests()
		setFiles(["go.mod"])
		setBinaries(["gopls"])

		expect(detectServersWithScope("/project", PROJECT_SCOPE).map((s) => s.name)).toEqual(["gopls"])
	})
})

describe("detectTrustBlockedCandidates", () => {
	it("reports the TypeScript winner using markers only", () => {
		setProjectWorkspaceCodeAllowed("/project", false)
		setFiles(["package.json", "node_modules/typescript/bin/tsc"])
		setBinaries(["typescript-language-server"])

		expect(detectTrustBlockedCandidates("/project", PROJECT_SCOPE).map((s) => s.name)).toEqual([
			"typescript-language-server",
		])
		expect(mockSpawnSync).not.toHaveBeenCalled()
		expect(mockExistsSync.mock.calls.some(([p]) => String(p).includes("node_modules/typescript"))).toBe(false)
	})

	it("returns no blocked candidate for trusted TypeScript", () => {
		setFiles(["package.json"])
		expect(detectTrustBlockedCandidates("/project", PROJECT_SCOPE)).toEqual([])
	})

	it("returns no blocked candidate for another language without trust state", () => {
		resetProjectScopeTrustForTests()
		setFiles(["go.mod"])
		expect(detectTrustBlockedCandidates("/project", PROJECT_SCOPE)).toEqual([])
	})
})
