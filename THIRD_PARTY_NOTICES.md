# Third-Party Notices

This repository depends on third-party packages installed via npm when building or running `packages/mcp-server` (`project-knowledge-mcp`):

- `@modelcontextprotocol/sdk` (MIT) — MCP TypeScript SDK used for stdio server transport and request/tool schemas.
- `typescript` (Apache-2.0) — TypeScript Compiler API used for AST parsing of `.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, and `.cjs` source files.
- `web-tree-sitter` (MIT) — WebAssembly Tree-sitter runtime for polyglot AST extraction.
- `tree-sitter-wasms` (Unlicense) — Prebuilt WebAssembly grammar artifacts (`tree-sitter-python.wasm`, `tree-sitter-go.wasm`, `tree-sitter-rust.wasm`, `tree-sitter-java.wasm`, `tree-sitter-c.wasm`, `tree-sitter-cpp.wasm`, `tree-sitter-bash.wasm`) built from their upstream Tree-sitter language grammars.
- `@types/node` (MIT, devDependency) — Node.js TypeScript type definitions.

The `tools/maintain-project-records/` bundle (`v1.0.0`) and Python helpers use only the Python standard library and carry no external Python third-party packages.

All transitive npm dependencies in `packages/mcp-server/package-lock.json` use permissive licenses (MIT, ISC, Apache-2.0, BSD-2-Clause, BSD-3-Clause, Unlicense).
