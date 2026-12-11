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

3 minimal tools, `1,355 B` (~339 upfront tokens vs `12,384 B` for 14 schemas, `-89.1%`).

| Tool | Purpose |
|---|---|
| `gleam_rename` | Type-aware project-wide rename for functions, types, variants, constants, and record fields (`dry_run?`, `check?`) |
| `gleam_query` | Read-only (`readOnlyHint: true`): `symbols`, `workspace_symbols`, `definition`, `type_definition`, `hover`, `references`, `diagnostics`, `code_actions`, `packages`, `package_search`, `server_info`, `help` |
| `gleam_edit` | File edits: `format`, `apply_code_action`, `help` |

## Server flags

| Flag | Effect |
|---|---|
| `--read-only` | Expose only `gleam_query` (`473 B`, ~118 tokens) and block all writes |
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

Paired comparison against Serena 2.1.0 on Lustre v5.8.0 using Gleam 1.19.2: 40/40 shared direct calls, median tool latency `46.8 ms` vs `6.20 s`, cold outline `82.2 ms` vs `10.25 s`, median payload `0.41 KiB` vs `0.47 KiB`, plus 9/9 Claude Code `claude-opus-5-5` rename sessions at `10.90 s` vs `25.27 s`, `$0.02` vs `$0.07`, and `1` vs `6` tool calls per session. See [report.html](benchmarks/results/report.html).

![Serena vs Gleam MCP benchmark on Lustre v5.8.0](benchmarks/results/report-dark.png)
