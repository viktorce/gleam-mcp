#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { checkOfflineDependencyReadiness } from "./packages.js";
import { createGleamMcpServer } from "./server.js";
import { PACKAGE_VERSION } from "./version.js";
import { canonicalizePath, findGleamRoot, resolveGleamBinary } from "./workspace.js";

export interface CliOptions {
  readOnly: boolean;
  projectRoot?: string;
  gleamBin?: string;
  timeoutMs?: number;
  help: boolean;
  version: boolean;
}

export function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    readOnly: false,
    help: false,
    version: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--read-only") {
      opts.readOnly = true;
    } else if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--version" || arg === "-v") {
      opts.version = true;
    } else if (arg === "--project" || arg === "-p") {
      const val = argv[++i];
      if (!val || val.startsWith("-")) {
        throw new Error(`${arg} requires a directory path.`);
      }
      opts.projectRoot = val;
    } else if (arg === "--gleam-bin") {
      const val = argv[++i];
      if (!val || val.startsWith("-")) {
        throw new Error("--gleam-bin requires a path to the gleam binary.");
      }
      opts.gleamBin = val;
    } else if (arg === "--timeout-ms") {
      const val = argv[++i];
      if (!val || !/^\d+$/.test(val)) {
        throw new Error("--timeout-ms requires an integer >= 500.");
      }
      const parsed = Number.parseInt(val, 10);
      if (!Number.isSafeInteger(parsed) || parsed < 500) {
        throw new Error("--timeout-ms requires an integer >= 500.");
      }
      opts.timeoutMs = parsed;
    } else if (arg === "--stdio") {
      // Accepted for parity with MCP launcher wrappers; stdio is the default transport.
    } else {
      throw new Error(`Unknown argument: ${arg}. Run with --help for usage.`);
    }
  }

  return opts;
}

function printHelp(): void {
  console.error(
    [
      "gleam-mcp - Capability-aware MCP server for Gleam (gleam lsp + gleam check + build/packages)",
      "",
      "Usage: gleam-mcp [options]",
      "",
      "Options:",
      "  --read-only          Expose only read-only navigation, diagnostics, and package tools",
      "  --project, -p <dir>  Default Gleam project root directory",
      "  --gleam-bin <path>   Explicit path to the gleam executable (or set GLEAM_BIN)",
      "  --timeout-ms <ms>    Per-LSP-request timeout in milliseconds (default: 10000)",
      "  --stdio              Run over stdio transport (default)",
      "  --version, -v        Print version and exit",
      "  --help, -h           Print this help message and exit",
    ].join("\n"),
  );
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    process.exit(0);
  }
  if (opts.version) {
    console.log(`gleam-mcp ${PACKAGE_VERSION}`);
    process.exit(0);
  }

  const gleamBin = resolveGleamBinary(opts.gleamBin);
  const instance = createGleamMcpServer({
    gleamBin,
    defaultProjectRoot: opts.projectRoot,
    readOnly: opts.readOnly,
    requestTimeoutMs: opts.timeoutMs,
  });

  let shuttingDown = false;
  async function shutdown(code = 0): Promise<void> {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await instance.close();
    } catch {
      // Best-effort child cleanup on exit.
    }
    process.exit(code);
  }

  process.once("SIGINT", () => void shutdown(0));
  process.once("SIGTERM", () => void shutdown(0));
  process.stdin.once("end", () => void shutdown(0));
  process.stdin.once("close", () => void shutdown(0));

  const transport = new StdioServerTransport();
  await instance.server.connect(transport);

  // Pre-warm gleam lsp in the background when --project is supplied and offline
  // dependencies are already ready, so first tool latency drops without risking
  // surprise network downloads or blocking MCP initialization.
  if (opts.projectRoot) {
    try {
      const root = findGleamRoot(opts.projectRoot);
      if (checkOfflineDependencyReadiness(root).ready) {
        void instance.lspManager.getClient(root).ensureWarmedUp().catch(() => {});
      }
    } catch {
      // Non-fatal: wait for an explicit tool call to surface project errors.
    }
  }
}

const isDirectEntry =
  process.argv[1] !== undefined &&
  canonicalizePath(process.argv[1]) === canonicalizePath(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  main().catch((err) => {
    console.error(`[gleam-mcp] Fatal: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
