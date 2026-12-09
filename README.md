# gleam-mcp

Capability-aware MCP server for Gleam projects. It wraps `gleam lsp`, `gleam check`, and offline `build/packages` inspection so AI coding agents get fast semantic navigation and compiler diagnostics without generic LSP-bridge stalls.

## What it fixes over generic LSP bridges

- **No 10-second startup wait.** Spawns `gleam lsp` directly and warms up on first file open instead of stalling on startup `$/progress` timeouts.
- **Explicit network control.** `gleam-mcp` never runs `gleam deps download` itself, and `gleam_diagnostics` checks that declared registry dependencies exist in `build/packages` before running `gleam check` unless `allow_network: true` is passed. Note that `gleam lsp` itself may still attempt dependency resolution on a project with missing `build/packages` if opened unprefetched.
- **No hangs on unsupported LSP methods.** Inspects `initialize.capabilities` at runtime before calling optional methods like `workspace/symbol` or `textDocument/diagnostic`. When a future `gleam` release adds them, `gleam-mcp` switches automatically with the same normalized output contract.
- **Always fresh disk state.** Syncs modified `.gleam` files from disk into `gleam lsp`, restarts cleanly when files are deleted or `gleam.toml` / `manifest.toml` change, and verifies document snapshots before writing edits so concurrent changes never get corrupted.
- **Clean references and symbols.** Preserves single-line and multi-line `import` references, enforces `include_declaration: false` even though `gleam lsp` ignores it, sorts document symbols by source line, and tags `pub` versus private visibility.
- **Offline Hex package docs.** Reads `gleam.toml`, `manifest.toml`, local path dependencies, and `build/packages/*/src/**/*.gleam` directly so agents can inspect installed dependency signatures and docs without guessing.

## Build and test

```bash
npm install --ignore-scripts
npm run build
npm test
```

## Usage

```bash
node dist/index.js --project /path/to/gleam-project
node dist/index.js --read-only --project /path/to/gleam-project
```

Options:

- `--read-only`: Register only read-only navigation, diagnostics, and package inspection tools.
- `--project, -p <dir>`: Default Gleam project root directory.
- `--gleam-bin <path>`: Explicit path to `gleam` executable. Also reads `GLEAM_BIN`.
- `--timeout-ms <ms>`: Per-LSP-request timeout in milliseconds. Default is `10000`.

## Tools

Read-only tools:

- `gleam_server_info`: Toolchain version, workspace root, live LSP capabilities, and active fallback modes.
- `gleam_symbols`: Sorted file symbols with `pub`/`private` visibility, inferred signatures, and 1-based lines. Pass `symbol` and `include_body: true` to read one declaration without reading the whole file.
- `gleam_workspace_symbols`: Project-wide symbol search across `.gleam` files.
- `gleam_definition`: Go to definition by `symbol` and/or `line`/`column`, returning full definition snippets including `build/packages`.
- `gleam_type_definition`: Jump from a value or expression to its type definition.
- `gleam_hover`: Inferred type signature and doc comments.
- `gleam_references`: Cross-file references with `import` lines kept, `include_declaration` honored, and enclosing symbol context.
- `gleam_diagnostics`: Compiler errors and warnings for the project or a single file, with `target: "all"` dual-target support, `projectOk` and `otherFilesErrorCount` scope reporting, and `allow_network` opt-in.
- `gleam_code_actions`: List LSP quick fixes and refactors at a position or range with version-bound `action_id` handles.
- `gleam_packages`: List declared and installed packages with resolved versions and module lists.
- `gleam_package_search`: Search `pub` declarations and doc comments across installed packages.

Write tools, disabled under `--read-only`:

- `gleam_rename`: Type-aware cross-file rename with snapshot verification, rollback on write failure, optional `check: true` post-rename compiler verification, and `dry_run` preview.
- `gleam_apply_code_action`: Apply a code action by version-bound `action_id` or unique `title`, with `dry_run` preview.
- `gleam_format`: Format a `.gleam` file via `gleam lsp` with snapshot verification and `dry_run` check mode.

## Benchmark

The [Lustre benchmark](benchmarks/README.md) compares this server with Serena using paired MCP calls and Claude Code refactorings. It verifies exact edits and checks both Gleam targets before counting a rename as solved.
