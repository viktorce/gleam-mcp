# gleam-mcp

Capability-aware MCP server for Gleam coding agents, wrapping `gleam lsp`, `gleam check`, and offline `build/packages` inspection.

## Install

Requires Node.js 22+ and `gleam` on `PATH`.

```bash
npm ci --ignore-scripts
npm run build
node dist/index.js --project /path/to/gleam-project
```

## MCP tools

14 tools, `12,384 B` upfront schema. Write tools are omitted under `--read-only`.

| Tool | Purpose |
|---|---|
| `gleam_symbols` | Sorted file outline with visibility, inferred signatures, lines, and optional `symbol` + `include_body` |
| `gleam_workspace_symbols` | Project-wide symbol search across `.gleam` files, using native LSP or cached scans |
| `gleam_definition` | Jump to definition with snippets, including `build/packages` dependencies |
| `gleam_type_definition` | Jump from a value or expression to its type definition |
| `gleam_hover` | Inferred type signature and doc comments |
| `gleam_references` | Cross-file references keeping single and multi-line imports, honoring `include_declaration: false` |
| `gleam_diagnostics` | Offline-safe `gleam check` with `target: "all"` dual-target support and file vs project counts |
| `gleam_code_actions` | Quick fixes and refactors with version-bound `action_id` handles |
| `gleam_packages` | Declared and installed packages in `build/packages` and local path dependencies |
| `gleam_package_search` | Offline search over installed Hex package `pub` signatures and docs |
| `gleam_server_info` | Gleam version, workspace root, live LSP capabilities, and active fallback modes |
| `gleam_rename` | Atomic cross-file rename with snapshot checks, rollback, `dry_run`, and optional `check: true` |
| `gleam_apply_code_action` | Apply a code action by `action_id` or unique `title` with `dry_run` preview |
| `gleam_format` | Format a `.gleam` file via `gleam lsp` with snapshot checks and `dry_run` mode |

## Server flags

| Flag | Effect |
|---|---|
| `--read-only` | Expose only the 11 read-only tools and block all writes |
| `--project, -p <dir>` | Default Gleam project root; pre-warms `gleam lsp` when offline deps are ready |
| `--gleam-bin <path>` | Explicit `gleam` executable path; also reads `GLEAM_BIN` |
| `--timeout-ms <ms>` | Per-LSP-request timeout in milliseconds, default `10000` |

## Benchmark

72 paired refactoring sessions on [Lustre v5.8.0](https://github.com/lustre-labs/lustre/tree/43d50c6b75a71b04622b3e944a33d720e55b472e), 12 tasks x 3 repeats, `claude-haiku-5-5`, comparing no LSP against `gleam-mcp` with identical built-in tools. See [baseline-report.html](benchmarks/results/baseline-report.html) and [benchmarks/README.md](benchmarks/README.md).

![Baseline vs Gleam MCP benchmark on Lustre v5.8.0](docs/benchmark.png)

## Testing

```bash
npm run typecheck
npm test
node --test benchmarks/report.test.mjs
```

## Serena vs Gleam MCP

Paired comparison against Serena 2.1.0 on Lustre v5.8.0 using Gleam 1.19.2: 40/40 shared direct calls, median tool latency `47.9 ms` vs `6.17 s`, cold outline `85.5 ms` vs `10.18 s`, median payload `0.41 KiB` vs `0.47 KiB`, plus 9/9 Claude Code `claude-opus-5-5` rename sessions at `14.20 s` vs `22.50 s` and `$0.03` vs `$0.07`. See [report.html](benchmarks/results/report.html).

![Serena vs Gleam MCP benchmark on Lustre v5.8.0](benchmarks/results/report-dark.png)
