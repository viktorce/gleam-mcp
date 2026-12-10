# gleam-mcp

Capability-aware MCP server for Gleam projects. It wraps `gleam lsp`, `gleam check`, and offline `build/packages` inspection so AI coding agents get fast semantic navigation and compiler diagnostics without generic LSP-bridge stalls.

## What it fixes over generic LSP bridges

- **No 10-second startup wait.** Spawns `gleam lsp` directly and warms up on first file open instead of stalling on startup `$/progress` timeouts.
- **Explicit network control.** `gleam-mcp` never runs `gleam deps download` itself, and `gleam_diagnostics` checks that declared registry dependencies exist in `build/packages` before running `gleam check` unless `allow_network: true` is passed. Note that `gleam lsp` itself may still attempt dependency resolution on a project with missing `build/packages` if opened unprefetched.
- **No hangs on unsupported LSP methods.** Inspects `initialize.capabilities` at runtime before calling optional methods like `workspace/symbol` or `textDocument/diagnostic`. When a future `gleam` release adds them, `gleam-mcp` switches automatically with the same normalized output contract.
- **Always fresh disk state.** Syncs modified `.gleam` files from disk into `gleam lsp`, restarts cleanly when files are deleted or `gleam.toml` / `manifest.toml` change, and verifies document snapshots before writing edits so concurrent changes never get corrupted.
- **Clean references and symbols.** Preserves single-line and multi-line `import` references, enforces `include_declaration: false` even though `gleam lsp` ignores it, sorts document symbols by source line, and tags `pub` versus private visibility.
- **Offline Hex package docs.** Reads `gleam.toml`, `manifest.toml`, local path dependencies, and `build/packages/*/src/**/*.gleam` directly so agents can inspect installed dependency signatures and docs without guessing.

## Benchmark: Serena vs Gleam MCP on Lustre

Paired benchmark on [Lustre v5.8.0](https://github.com/lustre-labs/lustre/tree/43d50c6b75a71b04622b3e944a33d720e55b472e), 41 modules and 19,531 lines, comparing Serena 2.1.0 and Gleam MCP 0.1.0 using Gleam 1.19.2. Both arms ran offline against identical fresh checkouts and warm compiler caches.

![Serena vs Gleam MCP benchmark on Lustre v5.8.0. Agent refactorings: 9 of 9 solved for both, median cost $0.07 vs $0.03, median time 22.50 s vs 14.20 s, median tool calls 6 vs 2. Direct MCP calls: 40 of 40 shared tasks solved for both, median tool time 6.17 s vs 47.9 ms, median cold outline 10.18 s vs 85.5 ms, median response size 0.47 KiB vs 0.41 KiB.](benchmarks/results/report-dark.png)

- **Agent refactorings, Claude Code `claude-opus-5-5`, 3 pairs per task:** 9 of 9 solved for both arms, median session time 14.20 s vs 22.50 s, median estimated API cost $0.03 vs $0.07, median turns 3 vs 7, median tool calls 2 vs 6.
- **Direct MCP calls, 5 pairs per task:** 40 of 40 shared tasks solved for both arms, median tool latency 47.9 ms vs 6.17 s, median cold outline 85.5 ms vs 10.18 s, median response size 0.41 KiB vs 0.47 KiB. All 14 Gleam MCP tool schemas total 12,384 B, smaller than Serena's 7-tool benchmark subset at 12,449 B.
- **Full interactive report and data:** [benchmarks/results/report.html](benchmarks/results/report.html) · [benchmarks/results/summary.json](benchmarks/results/summary.json) · [Reproduction instructions](benchmarks/README.md)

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
