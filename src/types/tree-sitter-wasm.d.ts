// Bun build-time file imports: under `--compile` each asset embeds in the
// executable and the default export is a readable path inside $bunfs.
declare module "web-tree-sitter/web-tree-sitter.wasm" {
	const treeSitterWasmPath: string
	export default treeSitterWasmPath
}

declare module "tree-sitter-bash/tree-sitter-bash.wasm" {
	const treeSitterBashWasmPath: string
	export default treeSitterBashWasmPath
}
