import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { runDiagnostics } from "./diagnostics.js";
import { applyTextEdits, applyWorkspaceEdit } from "./edits.js";
import { type DocumentSnapshot, type GleamLspClient, LspManager } from "./lsp-client.js";
import { listInstalledPackages, searchInstalledPackages } from "./packages.js";
import {
  detectDeclarationVisibility,
  extractDefinitionSnippet,
  extractLocationParts,
  findEnclosingSymbol,
  flattenSymbols,
  formatHover,
  isLineInImport,
  mapLspKind,
  normalizeDocumentSymbols,
  rangesOverlap,
  resolvePosition,
  splitLines,
  validateRangeEnd,
} from "./symbols.js";
import type { LspRange, LspWorkspaceEdit, NormalizedSymbol, ReferenceEntry } from "./types.js";
import { PACKAGE_VERSION } from "./version.js";
import {
  canonicalizePath,
  findGleamRoot,
  getGleamVersion,
  isInsideDir,
  listProjectGleamFiles,
  pathToUri,
  relativeToRoot,
  resolveProjectFile,
  uriToPath,
} from "./workspace.js";

export interface GleamMcpServerOptions {
  gleamBin: string;
  defaultProjectRoot?: string | undefined;
  readOnly?: boolean | undefined;
  requestTimeoutMs?: number | undefined;
}

interface CachedDocSymbols {
  content: string;
  workspaceRevision: number;
  symbols: NormalizedSymbol[];
}

interface StoredCodeAction {
  id: string;
  root: string;
  absFile: string;
  documentVersion: number;
  workspaceRevision: number;
  title: string;
  edit: LspWorkspaceEdit | undefined;
  snapshots: Map<string, DocumentSnapshot>;
}

export interface GleamMcpInstance {
  server: McpServer;
  lspManager: LspManager;
  close: () => Promise<void>;
}

const MAX_STORED_CODE_ACTIONS = 200;

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const WRITE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} as const;

const nonEmptySymbolSchema = z
  .string()
  .trim()
  .min(1, "symbol must be a non-empty string")
  .optional();

export function createGleamMcpServer(options: GleamMcpServerOptions): GleamMcpInstance {
  const gleamBin = options.gleamBin;
  const readOnly = Boolean(options.readOnly);
  const defaultProjectRoot = options.defaultProjectRoot
    ? canonicalizePath(options.defaultProjectRoot)
    : undefined;
  const lspManager = new LspManager(gleamBin, options.requestTimeoutMs);
  const symbolCache = new Map<string, CachedDocSymbols>();
  const storedActions = new Map<string, StoredCodeAction>();
  let cachedVersion: string | undefined;

  const server = new McpServer({
    name: "gleam-mcp",
    version: PACKAGE_VERSION,
  });

  function storeAction(action: StoredCodeAction): void {
    storedActions.set(action.id, action);
    if (storedActions.size > MAX_STORED_CODE_ACTIONS) {
      const oldestKey = storedActions.keys().next().value;
      if (oldestKey !== undefined) {
        storedActions.delete(oldestKey);
      }
    }
  }

  function resolveRoot(projectRoot?: string, filePath?: string): string {
    // When project_root is explicitly provided, fail loudly if it is invalid
    // instead of silently falling back to defaultProjectRoot.
    if (projectRoot !== undefined) {
      return findGleamRoot(projectRoot);
    }
    if (filePath !== undefined) {
      return resolveProjectFile(filePath, defaultProjectRoot, {
        allowBuildPackages: true,
        mustExist: false,
        requireGleamExt: false,
      }).root;
    }
    if (defaultProjectRoot !== undefined) {
      return findGleamRoot(defaultProjectRoot);
    }
    return findGleamRoot(process.cwd());
  }

  /**
   * Synchronize workspace (unless already synced by caller) and return normalized
   * document symbols atomically alongside the validated workspaceRevision and
   * document snapshots so callers cannot mix stale symbols with newer snapshots.
   */
  async function getNormalizedSymbols(
    client: GleamLspClient,
    projectRoot: string,
    absFile: string,
    options?: { skipWorkspaceSync?: boolean },
  ): Promise<{
    snapshot: DocumentSnapshot;
    symbols: NormalizedSymbol[];
    workspaceRevision: number;
    snapshots: Map<string, DocumentSnapshot>;
  }> {
    const canonFile = canonicalizePath(absFile);
    if (!options?.skipWorkspaceSync) {
      await client.syncWorkspace();
    }
    const snapshot = await client.syncFile(canonFile);
    const preRev = client.workspaceRevision;
    if (snapshot.workspaceRevision !== preRev) {
      throw new Error(
        "Workspace changed while syncing file for symbol lookup. Retry the operation.",
      );
    }

    const cached = symbolCache.get(canonFile);
    if (
      cached &&
      cached.content === snapshot.content &&
      cached.workspaceRevision === preRev
    ) {
      return {
        snapshot,
        symbols: cached.symbols,
        workspaceRevision: preRev,
        snapshots: client.getAllDocumentSnapshots(),
      };
    }

    const { snapshot: freshSnapshot, symbols: raw } = await client.documentSymbols(canonFile, {
      skipWorkspaceSync: true,
    });
    if (client.workspaceRevision !== preRev || freshSnapshot.workspaceRevision !== preRev) {
      throw new Error(
        "Workspace changed while gleam lsp was computing document symbols. Retry the operation.",
      );
    }
    const relFile = relativeToRoot(projectRoot, canonFile);
    const normalized = normalizeDocumentSymbols(raw, freshSnapshot.content, relFile);

    // Avoid caching empty symbol lists for non-empty files (e.g. during transient compile failures).
    if (normalized.length > 0 || freshSnapshot.content.trim().length === 0) {
      symbolCache.set(canonFile, {
        content: freshSnapshot.content,
        workspaceRevision: preRev,
        symbols: normalized,
      });
    } else {
      symbolCache.delete(canonFile);
    }

    return {
      snapshot: freshSnapshot,
      symbols: normalized,
      workspaceRevision: preRev,
      snapshots: client.getAllDocumentSnapshots(),
    };
  }

  async function resolveTargetPosition(args: {
    file_path: string;
    project_root?: string | undefined;
    symbol?: string | undefined;
    line?: number | undefined;
    column?: number | undefined;
    skipWorkspaceSync?: boolean;
  }) {
    const { root, absolutePath, relativePath } = resolveProjectFile(
      args.file_path,
      args.project_root ?? defaultProjectRoot,
      { allowBuildPackages: false, mustExist: true, requireGleamExt: true },
    );
    const client = lspManager.getClient(root);
    const { snapshot, symbols, workspaceRevision, snapshots } = await getNormalizedSymbols(
      client,
      root,
      absolutePath,
      {
        skipWorkspaceSync: args.skipWorkspaceSync ?? false,
      },
    );
    // Guard the microtask boundary between getNormalizedSymbols returning and this continuation.
    if (client.workspaceRevision !== workspaceRevision) {
      throw new Error(
        "Workspace changed while resolving symbol position. Retry the operation.",
      );
    }
    const resolved = resolvePosition({
      content: snapshot.content,
      symbols,
      symbol: args.symbol,
      line: args.line,
      column: args.column,
    });
    return {
      root,
      absolutePath,
      relativePath,
      client,
      snapshot,
      workspaceRevision,
      snapshots,
      content: snapshot.content,
      symbols,
      resolved,
    };
  }

  // 1. gleam_server_info
  server.registerTool(
    "gleam_server_info",
    {
      title: "Gleam Server Info",
      description:
        "Inspect the Gleam toolchain version, workspace root, live gleam lsp capabilities, and which features use native LSP vs local fallbacks.",
      inputSchema: {
        project_root: z
          .string()
          .optional()
          .describe("Path inside a Gleam project (optional if --project or cwd is a Gleam project)."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    withToolErrorHandling(async ({ project_root }) => {
      const root = resolveRoot(project_root);
      const client = lspManager.getClient(root);
      await client.ensureWarmedUp();
      if (!cachedVersion) {
        cachedVersion = getGleamVersion(gleamBin);
      }
      return okJson({
        serverVersion: PACKAGE_VERSION,
        gleamVersion: cachedVersion,
        gleamBin,
        projectRoot: root,
        readOnly,
        openDocuments: client.openDocumentCount,
        workspaceRevision: client.workspaceRevision,
        capabilities: Object.keys(client.capabilities).sort(),
        featureModes: {
          workspaceSymbols: client.hasCapability("workspaceSymbolProvider")
            ? "native-lsp"
            : "cached-documentSymbol-scan",
          diagnostics: client.hasCapability("diagnosticProvider")
            ? "native-lsp-pull"
            : "gleam-check-cli",
          typeDefinition: client.hasCapability("typeDefinitionProvider")
            ? "native-lsp"
            : "unsupported",
          codeActions: client.hasCapability("codeActionProvider")
            ? "native-lsp"
            : "unsupported",
          rename: client.hasCapability("renameProvider")
            ? "native-lsp"
            : "unsupported",
          formatting: client.hasCapability("documentFormattingProvider")
            ? "native-lsp"
            : "unsupported",
        },
      });
    }),
  );

  // 2. gleam_symbols
  server.registerTool(
    "gleam_symbols",
    {
      title: "Gleam Document Symbols",
      description:
        "List functions, custom types, variants, record fields, type aliases, and constants in a .gleam file, sorted by line number with pub/private visibility and 1-based positions.",
      inputSchema: {
        file_path: z.string().describe("Path to a .gleam source file (absolute or relative to project root)."),
        project_root: z.string().optional().describe("Optional Gleam project root directory."),
        visibility: z
          .enum(["all", "pub", "private"])
          .optional()
          .describe("Filter top-level symbols by visibility (default: all)."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    withToolErrorHandling(async ({ file_path, project_root, visibility }) => {
      const { root, absolutePath, relativePath } = resolveProjectFile(
        file_path,
        project_root ?? defaultProjectRoot,
        { allowBuildPackages: true, mustExist: true, requireGleamExt: true },
      );
      const client = lspManager.getClient(root);
      const { symbols } = await getNormalizedSymbols(client, root, absolutePath);
      const filtered =
        !visibility || visibility === "all"
          ? symbols
          : symbols.filter((s) => s.visibility === visibility);

      return okJson({
        file: relativePath,
        count: filtered.length,
        symbols: filtered,
      });
    }),
  );

  // 3. gleam_workspace_symbols
  server.registerTool(
    "gleam_workspace_symbols",
    {
      title: "Gleam Workspace Symbol Search",
      description:
        "Search functions, types, variants, record fields, and constants across the entire Gleam project. Uses native workspace/symbol when supported by gleam lsp, otherwise scans cached document symbols across project files.",
      inputSchema: {
        query: z.string().describe("Case-insensitive substring to match against symbol names or name paths (empty string lists all)."),
        project_root: z.string().optional().describe("Optional Gleam project root directory."),
        kind: z
          .enum(["Function", "Type", "TypeAlias", "Variant", "Field", "Constant"])
          .optional()
          .describe("Optional symbol kind filter."),
        visibility: z
          .enum(["all", "pub", "private"])
          .optional()
          .describe("Filter by pub/private visibility (default: all)."),
        limit: z.number().int().min(1).max(200).optional().describe("Maximum results to return (default: 50)."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    withToolErrorHandling(async ({ query, project_root, kind, visibility, limit }) => {
      const root = resolveRoot(project_root);
      const client = lspManager.getClient(root);
      const maxResults = limit ?? 50;
      const queryLower = query.trim().toLowerCase();

      const native = await client.workspaceSymbols(query);
      if (native !== null) {
        const docSymsCache = new Map<string, NormalizedSymbol[]>();
        const linesCache = new Map<string, string[]>();
        const normalizedNative = [];

        for (const s of native) {
          const absPath = uriToPath(s.location.uri);
          const relFile = relativeToRoot(root, absPath);
          const startLine0 = s.location.range.start.line;
          const endLine0 = s.location.range.end.line;
          const startLine1 = startLine0 + 1;

          let flatDocSyms = docSymsCache.get(absPath);
          if (!flatDocSyms) {
            if (fs.existsSync(absPath) && isInsideDir(absPath, root)) {
              const loaded = await getNormalizedSymbols(client, root, absPath, {
                skipWorkspaceSync: true,
              });
              flatDocSyms = flattenSymbols(loaded.symbols);
              linesCache.set(absPath, splitLines(loaded.snapshot.content));
            } else {
              flatDocSyms = [];
              try {
                linesCache.set(absPath, splitLines(fs.readFileSync(absPath, "utf8")));
              } catch {
                linesCache.set(absPath, []);
              }
            }
            docSymsCache.set(absPath, flatDocSyms);
          }

          const matchedDocSym =
            flatDocSyms.find((d) => d.name === s.name && d.selectionLine === startLine1) ??
            flatDocSyms.find((d) => d.name === s.name && d.startLine === startLine1);

          const lines = linesCache.get(absPath) ?? [];
          const lineText = lines[startLine0] ?? "";
          const normKind =
            matchedDocSym?.kind ??
            mapLspKind(s.kind, lines, startLine0, endLine0, s.containerName ? "Type" : undefined);
          const vis = matchedDocSym?.visibility ?? detectDeclarationVisibility(lineText);
          const namePath =
            matchedDocSym?.namePath ?? (s.containerName ? `${s.containerName}/${s.name}` : s.name);

          if (kind && normKind !== kind) continue;
          if (visibility && visibility !== "all" && vis !== visibility) continue;

          normalizedNative.push({
            name: s.name,
            namePath,
            kind: normKind,
            visibility: vis,
            signature: matchedDocSym?.signature,
            file: relFile,
            line: matchedDocSym?.selectionLine ?? startLine1,
            column: matchedDocSym?.selectionColumn ?? s.location.range.start.character + 1,
          });
        }

        return okJson({
          mode: "native-lsp",
          query,
          filesScanned: docSymsCache.size,
          totalMatches: normalizedNative.length,
          truncated: normalizedNative.length > maxResults,
          symbols: normalizedNative.slice(0, maxResults),
        });
      }

      const files = await client.syncWorkspace();
      const all: NormalizedSymbol[] = [];
      for (const file of files) {
        const { symbols } = await getNormalizedSymbols(client, root, file, {
          skipWorkspaceSync: true,
        });
        all.push(...flattenSymbols(symbols));
      }

      const matched = all.filter((s) => {
        if (kind && s.kind !== kind) return false;
        if (visibility && visibility !== "all" && s.visibility !== visibility) return false;
        if (!queryLower) return true;
        return (
          s.name.toLowerCase().includes(queryLower) ||
          s.namePath.toLowerCase().includes(queryLower) ||
          s.file.toLowerCase().includes(queryLower)
        );
      });

      if (queryLower) {
        matched.sort((a, b) => {
          const rank = (s: NormalizedSymbol): number => {
            if (s.name.toLowerCase() === queryLower) return 0;
            if (s.name.toLowerCase().startsWith(queryLower)) return 1;
            if (s.name.toLowerCase().includes(queryLower)) return 2;
            return 3;
          };
          return rank(a) - rank(b) || a.file.localeCompare(b.file) || a.selectionLine - b.selectionLine;
        });
      }

      return okJson({
        mode: "cached-documentSymbol-scan",
        query,
        filesScanned: files.length,
        totalMatches: matched.length,
        truncated: matched.length > maxResults,
        symbols: matched.slice(0, maxResults).map((s) => ({
          name: s.name,
          namePath: s.namePath,
          kind: s.kind,
          visibility: s.visibility,
          signature: s.signature,
          file: s.file,
          line: s.selectionLine,
          column: s.selectionColumn,
        })),
      });
    }),
  );

  // 4. gleam_definition
  server.registerTool(
    "gleam_definition",
    {
      title: "Gleam Go To Definition",
      description:
        "Jump to the definition of a Gleam function, type, variant, record field, or variable, returning the target location and full definition snippet (including installed dependencies in build/packages).",
      inputSchema: {
        file_path: z.string().describe("Path to the source .gleam file."),
        symbol: nonEmptySymbolSchema.describe(
          "Identifier or qualified expression to locate (e.g. `guest`, `user.guest`, `u.name`, `Role/Admin`).",
        ),
        line: z.number().int().min(1).optional().describe("1-based line number."),
        column: z.number().int().min(1).optional().describe("1-based column number."),
        project_root: z.string().optional().describe("Optional Gleam project root directory."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    withToolErrorHandling(async ({ file_path, symbol, line, column, project_root }) => {
      const { root, absolutePath, client, resolved } = await resolveTargetPosition({
        file_path,
        project_root,
        symbol,
        line,
        column,
      });

      const rawLocations = await client.definition(absolutePath, resolved.position, {
        skipSync: true,
      });
      const definitions = await buildDefinitionResults(
        rawLocations,
        root,
        client,
        getNormalizedSymbols,
      );

      return okJson({
        queryPosition: {
          file: relativeToRoot(root, absolutePath),
          line: resolved.line,
          column: resolved.column,
          matchedBy: resolved.matchedBy,
        },
        count: definitions.length,
        definitions,
      });
    }),
  );

  // 5. gleam_type_definition
  server.registerTool(
    "gleam_type_definition",
    {
      title: "Gleam Go To Type Definition",
      description:
        "Jump from a Gleam variable, parameter, field, or expression to the definition of its type.",
      inputSchema: {
        file_path: z.string().describe("Path to the source .gleam file."),
        symbol: nonEmptySymbolSchema.describe(
          "Identifier or qualified expression on the target line or in the file.",
        ),
        line: z.number().int().min(1).optional().describe("1-based line number."),
        column: z.number().int().min(1).optional().describe("1-based column number."),
        project_root: z.string().optional().describe("Optional Gleam project root directory."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    withToolErrorHandling(async ({ file_path, symbol, line, column, project_root }) => {
      const { root, absolutePath, client, resolved } = await resolveTargetPosition({
        file_path,
        project_root,
        symbol,
        line,
        column,
      });

      const rawLocations = await client.typeDefinition(absolutePath, resolved.position, {
        skipSync: true,
      });
      if (rawLocations === null) {
        return okJson({
          supported: false,
          message: "Installed gleam lsp does not advertise typeDefinitionProvider.",
          definitions: [],
        });
      }

      const definitions = await buildDefinitionResults(
        rawLocations,
        root,
        client,
        getNormalizedSymbols,
      );
      return okJson({
        supported: true,
        queryPosition: {
          file: relativeToRoot(root, absolutePath),
          line: resolved.line,
          column: resolved.column,
          matchedBy: resolved.matchedBy,
        },
        count: definitions.length,
        definitions,
      });
    }),
  );

  // 6. gleam_hover
  server.registerTool(
    "gleam_hover",
    {
      title: "Gleam Hover Type & Docs",
      description:
        "Get the inferred Gleam type signature and doc comment for a symbol or expression.",
      inputSchema: {
        file_path: z.string().describe("Path to the source .gleam file."),
        symbol: nonEmptySymbolSchema.describe("Identifier or qualified expression to inspect."),
        line: z.number().int().min(1).optional().describe("1-based line number."),
        column: z.number().int().min(1).optional().describe("1-based column number."),
        project_root: z.string().optional().describe("Optional Gleam project root directory."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    withToolErrorHandling(async ({ file_path, symbol, line, column, project_root }) => {
      const { root, absolutePath, client, resolved } = await resolveTargetPosition({
        file_path,
        project_root,
        symbol,
        line,
        column,
      });

      const hover = await client.hover(absolutePath, resolved.position, { skipSync: true });
      if (!hover) {
        return okJson({
          found: false,
          queryPosition: {
            file: relativeToRoot(root, absolutePath),
            line: resolved.line,
            column: resolved.column,
            matchedBy: resolved.matchedBy,
          },
        });
      }

      const formatted = formatHover(hover);
      return okJson({
        found: true,
        queryPosition: {
          file: relativeToRoot(root, absolutePath),
          line: resolved.line,
          column: resolved.column,
          matchedBy: resolved.matchedBy,
        },
        type: formatted.type,
        docs: formatted.docs,
      });
    }),
  );

  // 7. gleam_references
  server.registerTool(
    "gleam_references",
    {
      title: "Gleam Find References",
      description:
        "Find all references to a function, type, variant, record field, constant, or variable across the project. Preserves single-line and multi-line import references and accurately honors include_declaration=false.",
      inputSchema: {
        file_path: z.string().describe("Path to the source .gleam file."),
        symbol: nonEmptySymbolSchema.describe("Identifier or symbol name path to locate."),
        line: z.number().int().min(1).optional().describe("1-based line number."),
        column: z.number().int().min(1).optional().describe("1-based column number."),
        include_declaration: z
          .boolean()
          .optional()
          .describe("Whether to include the symbol's own declaration site (default: true)."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(500)
          .optional()
          .describe("Maximum reference entries to return (default: 200)."),
        project_root: z.string().optional().describe("Optional Gleam project root directory."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    withToolErrorHandling(
      async ({ file_path, symbol, line, column, include_declaration, limit, project_root }) => {
        const includeDeclaration = include_declaration ?? true;
        const maxResults = limit ?? 200;
        const { root, absolutePath, client, symbols: queryDocSymbols, resolved } =
          await resolveTargetPosition({
            file_path,
            project_root,
            symbol,
            line,
            column,
          });

        const rawRefs = await client.references(
          absolutePath,
          resolved.position,
          includeDeclaration,
          { skipSync: true },
        );

        // Identify declaration spans because gleam lsp ignores includeDeclaration=false.
        const declLocations = await client.definition(absolutePath, resolved.position, {
          skipSync: true,
        });
        const declRangesByUri = new Map<string, LspRange[]>();
        const addDeclRange = (uri: string, range: LspRange) => {
          const canonUri = pathToUri(uriToPath(uri));
          const list = declRangesByUri.get(canonUri) ?? [];
          list.push(range);
          declRangesByUri.set(canonUri, list);
        };

        for (const loc of declLocations) {
          const parts = extractLocationParts(loc);
          addDeclRange(parts.uri, parts.range);
        }

        const queryUri = pathToUri(absolutePath);
        for (const sym of flattenSymbols(queryDocSymbols)) {
          if (
            sym.selectionLine === resolved.line &&
            resolved.column >= sym.selectionColumn &&
            resolved.column <= sym.selectionColumn + sym.name.length
          ) {
            addDeclRange(queryUri, {
              start: { line: sym.selectionLine - 1, character: sym.selectionColumn - 1 },
              end: {
                line: sym.selectionLine - 1,
                character: sym.selectionColumn - 1 + sym.name.length,
              },
            });
          }
        }

        // For local variables / function parameters queried on their own declaration,
        // gleam lsp returns empty definition and locals are absent from documentSymbol.
        // If sibling references exist, probe definition from a sibling; if only the
        // queried binding itself was returned, it is an unused declaration.
        if (declRangesByUri.size === 0 && rawRefs.length > 0) {
          const queryPointRange: LspRange = {
            start: resolved.position,
            end: resolved.position,
          };
          const sibling = rawRefs.find((r) => {
            const sameFile = pathToUri(uriToPath(r.uri)) === queryUri;
            return !(sameFile && rangesOverlap(r.range, queryPointRange));
          });
          if (sibling) {
            const sibAbs = uriToPath(sibling.uri);
            if (fs.existsSync(sibAbs)) {
              const inferred = await client.definition(sibAbs, sibling.range.start, {
                skipSync: true,
              });
              for (const loc of inferred) {
                const parts = extractLocationParts(loc);
                addDeclRange(parts.uri, parts.range);
              }
            }
          } else if (rawRefs.length === 1) {
            const onlyRef = rawRefs[0]!;
            if (
              pathToUri(uriToPath(onlyRef.uri)) === queryUri &&
              rangesOverlap(onlyRef.range, queryPointRange)
            ) {
              addDeclRange(onlyRef.uri, onlyRef.range);
            }
          }
        }

        const fileCache = new Map<string, { lines: string[]; symbols: NormalizedSymbol[] }>();
        const entries: ReferenceEntry[] = [];

        for (const ref of rawRefs) {
          const refAbs = uriToPath(ref.uri);
          // Defensively skip non-existent files.
          if (!fs.existsSync(refAbs)) {
            continue;
          }

          const refCanonUri = pathToUri(refAbs);
          const declRanges = declRangesByUri.get(refCanonUri) ?? [];
          const isDeclaration = declRanges.some((dr) => rangesOverlap(ref.range, dr));

          if (!includeDeclaration && isDeclaration) {
            continue;
          }

          let info = fileCache.get(refAbs);
          if (!info) {
            const loaded = await getNormalizedSymbols(client, root, refAbs, {
              skipWorkspaceSync: true,
            });
            info = { lines: splitLines(loaded.snapshot.content), symbols: loaded.symbols };
            fileCache.set(refAbs, info);
          }

          const line1 = ref.range.start.line + 1;
          const col1 = ref.range.start.character + 1;
          const lineText = info.lines[ref.range.start.line] ?? "";
          const importFlag = isLineInImport(info.lines, ref.range.start.line);
          const enclosing = importFlag
            ? undefined
            : findEnclosingSymbol(info.symbols, line1, col1)?.namePath;

          entries.push({
            file: relativeToRoot(root, refAbs),
            line: line1,
            column: col1,
            endLine: ref.range.end.line + 1,
            endColumn: ref.range.end.character + 1,
            enclosingSymbol: enclosing,
            isImport: importFlag,
            isDeclaration,
            lineText: lineText.trim(),
          });
        }

        entries.sort(
          (a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column,
        );

        const truncated = entries.length > maxResults;
        const page = entries.slice(0, maxResults);

        return okJson({
          queryPosition: {
            file: relativeToRoot(root, absolutePath),
            line: resolved.line,
            column: resolved.column,
            matchedBy: resolved.matchedBy,
          },
          includeDeclaration,
          totalMatches: entries.length,
          truncated,
          count: page.length,
          references: page,
        });
      },
    ),
  );

  // 8. gleam_diagnostics
  server.registerTool(
    "gleam_diagnostics",
    {
      title: "Gleam Diagnostics",
      description:
        "Check a Gleam project or single file for compiler errors and warnings. Uses native pull diagnostics if supported by gleam lsp (when no target is specified), otherwise runs `gleam check` directly with a missing-dependency preflight to avoid surprise network fetches.",
      inputSchema: {
        project_root: z.string().optional().describe("Optional Gleam project root directory."),
        file_path: z.string().optional().describe("Optional .gleam file to filter diagnostics to."),
        target: z
          .enum(["erlang", "javascript"])
          .optional()
          .describe("Optional compilation target for `gleam check`."),
        allow_network: z
          .boolean()
          .optional()
          .describe("Allow `gleam check` to download missing Hex dependencies if build/packages is incomplete (default: false)."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(200)
          .optional()
          .describe("Maximum diagnostics to return (default: 100)."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    withToolErrorHandling(async ({ project_root, file_path, target, allow_network, limit }) => {
      const root = resolveRoot(project_root, file_path);
      const absFile = file_path
        ? resolveProjectFile(file_path, root, {
            allowBuildPackages: false,
            mustExist: true,
            requireGleamExt: true,
          }).absolutePath
        : undefined;
      const client = lspManager.getClient(root);
      const maxResults = limit ?? 100;
      const res = await runDiagnostics({
        client,
        gleamBin,
        projectRoot: root,
        filePath: absFile,
        target,
        allowNetwork: allow_network,
      });

      const truncated = res.diagnostics.length > maxResults;
      const page = res.diagnostics.slice(0, maxResults);

      return okJson({
        projectRoot: root,
        mode: res.mode,
        ok: res.ok,
        projectOk: res.projectOk,
        durationMs: res.durationMs,
        errorCount: res.diagnostics.filter((d) => d.severity === "error").length,
        warningCount: res.diagnostics.filter((d) => d.severity === "warning").length,
        otherFilesErrorCount: res.otherFilesErrorCount,
        otherFilesWarningCount: res.otherFilesWarningCount,
        totalDiagnostics: res.diagnostics.length,
        truncated,
        diagnostics: page,
      });
    }),
  );

  // 9. gleam_code_actions
  server.registerTool(
    "gleam_code_actions",
    {
      title: "Gleam Code Actions",
      description:
        "List available LSP quick fixes and refactors at a position or range in a .gleam file, returning stable action_id handles bound to the current document version.",
      inputSchema: {
        file_path: z.string().describe("Path to the source .gleam file."),
        symbol: nonEmptySymbolSchema.describe("Optional symbol to target."),
        line: z.number().int().min(1).optional().describe("1-based start line."),
        column: z.number().int().min(1).optional().describe("1-based start column."),
        end_line: z.number().int().min(1).optional().describe("Optional 1-based end line."),
        end_column: z.number().int().min(1).optional().describe("Optional 1-based end column."),
        project_root: z.string().optional().describe("Optional Gleam project root directory."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    withToolErrorHandling(
      async ({ file_path, symbol, line, column, end_line, end_column, project_root }) => {
        const {
          root,
          absolutePath,
          relativePath,
          client,
          snapshot,
          workspaceRevision: preRevision,
          snapshots: preSnapshots,
          content,
          resolved,
        } = await resolveTargetPosition({
          file_path,
          project_root,
          symbol,
          line,
          column,
        });

        const endPos = validateRangeEnd(content, resolved.line, resolved.column, end_line, end_column);
        const range: LspRange = {
          start: resolved.position,
          end: endPos,
        };

        // Revision and snapshots were captured at position resolution time BEFORE awaiting codeActions.
        const rangeDiags = client
          .getCachedDiagnostics(absolutePath)
          .filter((d) => rangesOverlap(d.range, range));
        const actions = await client.codeActions(absolutePath, range, rangeDiags, {
          skipSync: true,
        });

        if (client.workspaceRevision !== preRevision) {
          throw new Error(
            "Workspace changed while gleam lsp was computing code actions. Retry gleam_code_actions.",
          );
        }

        const listed = actions.map((a, index) => {
          const actionId = randomUUID();
          storeAction({
            id: actionId,
            root,
            absFile: absolutePath,
            documentVersion: snapshot.version,
            workspaceRevision: preRevision,
            title: a.title,
            edit: a.edit,
            snapshots: preSnapshots,
          });
          return {
            action_id: actionId,
            index,
            title: a.title,
            kind: a.kind,
            isPreferred: Boolean(a.isPreferred),
            hasEdit: Boolean(a.edit),
          };
        });

        return okJson({
          file: relativePath,
          documentVersion: snapshot.version,
          range: {
            startLine: range.start.line + 1,
            startColumn: range.start.character + 1,
            endLine: range.end.line + 1,
            endColumn: range.end.character + 1,
          },
          count: listed.length,
          actions: listed,
        });
      },
    ),
  );

  // 10. gleam_packages
  server.registerTool(
    "gleam_packages",
    {
      title: "Gleam Installed Packages",
      description:
        "List dependencies declared in gleam.toml / manifest.toml and installed offline under build/packages or local path dependencies, along with their module lists.",
      inputSchema: {
        project_root: z.string().optional().describe("Optional Gleam project root directory."),
        include_modules: z
          .boolean()
          .optional()
          .describe("Whether to include module name lists for each installed package (default: true)."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    withToolErrorHandling(async ({ project_root, include_modules }) => {
      const root = resolveRoot(project_root);
      const showModules = include_modules ?? true;
      const packages = listInstalledPackages(root);
      return okJson({
        projectRoot: root,
        count: packages.length,
        packages: packages.map((p) => ({
          name: p.name,
          version: p.version,
          source: p.source,
          isDev: p.isDev,
          moduleCount: p.modules.length,
          ...(showModules ? { modules: p.modules } : {}),
        })),
      });
    }),
  );

  // 11. gleam_package_search
  server.registerTool(
    "gleam_package_search",
    {
      title: "Gleam Package API & Docs Search",
      description:
        "Search public functions, types, opaque types, type aliases, constants, and doc comments across installed Hex packages in build/packages offline, or inspect a single dependency module's public API.",
      inputSchema: {
        query: z
          .string()
          .optional()
          .describe("Substring to match against package, module, symbol name, signature, or doc comments."),
        package_name: z.string().optional().describe("Restrict search to a specific package (e.g. `gleam_stdlib`)."),
        module_name: z.string().optional().describe("Restrict search to a specific module (e.g. `gleam/list`)."),
        kind: z
          .enum(["function", "type", "opaque_type", "type_alias", "constant"])
          .optional()
          .describe("Optional declaration kind filter."),
        limit: z.number().int().min(1).max(200).optional().describe("Maximum results to return (default: 40)."),
        project_root: z.string().optional().describe("Optional Gleam project root directory."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    withToolErrorHandling(async ({ query, package_name, module_name, kind, limit, project_root }) => {
      const root = resolveRoot(project_root);
      const res = searchInstalledPackages({
        projectRoot: root,
        query,
        packageName: package_name,
        moduleName: module_name,
        kind,
        limit: limit ?? 40,
      });
      return okJson({
        projectRoot: root,
        packagesSearched: res.packagesSearched,
        modulesSearched: res.modulesSearched,
        moduleDocs: res.moduleDocs,
        count: res.results.length,
        truncated: res.truncated,
        results: res.results,
      });
    }),
  );

  if (!readOnly) {
    // 12. gleam_rename
    server.registerTool(
      "gleam_rename",
      {
        title: "Gleam Rename Symbol",
        description:
          "Type-aware cross-file rename of a Gleam function, variable, type, variant, or record field via gleam lsp. Serializes mutations, validates document snapshots against disk, and supports dry_run preview.",
        inputSchema: {
          file_path: z.string().describe("Path to the source .gleam file."),
          new_name: z.string().trim().min(1).describe("New identifier name."),
          symbol: nonEmptySymbolSchema.describe("Symbol name or path to rename."),
          line: z.number().int().min(1).optional().describe("1-based line number."),
          column: z.number().int().min(1).optional().describe("1-based column number."),
          dry_run: z.boolean().optional().describe("Preview edits without writing to disk (default: false)."),
          project_root: z.string().optional().describe("Optional Gleam project root directory."),
        },
        annotations: WRITE_ANNOTATIONS,
      },
      withToolErrorHandling(async ({ file_path, new_name, symbol, line, column, dry_run, project_root }) => {
        const { root } = resolveProjectFile(
          file_path,
          project_root ?? defaultProjectRoot,
          { allowBuildPackages: false, mustExist: true, requireGleamExt: true },
        );
        const client = lspManager.getClient(root);

        return client.withWorkspaceLock(async () => {
          const {
            absolutePath,
            workspaceRevision: preRevision,
            snapshots,
            resolved,
          } = await resolveTargetPosition({
            file_path,
            project_root: root,
            symbol,
            line,
            column,
          });

          if (!client.hasCapability("renameProvider")) {
            throw new Error("Installed gleam lsp does not advertise renameProvider.");
          }

          const prepared = await client.prepareRename(absolutePath, resolved.position, {
            skipSync: true,
          });
          if (client.workspaceRevision !== preRevision) {
            throw new Error(
              "Workspace changed while gleam lsp was preparing rename. Retry gleam_rename.",
            );
          }
          const renameCap = client.capabilities.renameProvider;
          if (typeof renameCap === "object" && renameCap?.prepareProvider && prepared === null) {
            throw new Error(
              `Symbol at ${relativeToRoot(root, absolutePath)}:${resolved.line}:${resolved.column} cannot be renamed.`,
            );
          }

          const edit = await client.rename(absolutePath, resolved.position, new_name, {
            skipSync: true,
          });
          if (client.workspaceRevision !== preRevision) {
            throw new Error(
              "Workspace changed while gleam lsp was computing rename edits. Retry gleam_rename.",
            );
          }
          if (!edit) {
            return okJson({
              renamed: false,
              message: "gleam lsp returned no edits for rename.",
            });
          }

          const summary = await applyWorkspaceEdit({
            edit,
            projectRoot: root,
            client,
            dryRun: Boolean(dry_run),
            snapshots,
          });
          if (!dry_run && summary.changedFiles > 0) {
            symbolCache.clear();
          }
          return okJson({
            renamed: !dry_run && summary.changedFiles > 0,
            newName: new_name,
            ...summary,
          });
        });
      }),
    );

    // 13. gleam_apply_code_action
    server.registerTool(
      "gleam_apply_code_action",
      {
        title: "Gleam Apply Code Action",
        description:
          "Apply a code action returned by gleam_code_actions using its stable action_id (preferred, rejects stale documents) or by exact/unique title. Supports dry_run preview.",
        inputSchema: {
          action_id: z
            .string()
            .trim()
            .min(1)
            .optional()
            .describe("Stable action_id returned by gleam_code_actions."),
          file_path: z
            .string()
            .optional()
            .describe("Path to the source .gleam file (required when selecting by title instead of action_id)."),
          title: z
            .string()
            .trim()
            .min(1)
            .optional()
            .describe("Exact or uniquely matching title of the code action."),
          symbol: nonEmptySymbolSchema.describe("Optional symbol to target when selecting by title."),
          line: z.number().int().min(1).optional().describe("1-based start line (for title selection)."),
          column: z.number().int().min(1).optional().describe("1-based start column (for title selection)."),
          end_line: z.number().int().min(1).optional().describe("Optional 1-based end line (for title selection)."),
          end_column: z.number().int().min(1).optional().describe("Optional 1-based end column (for title selection)."),
          dry_run: z.boolean().optional().describe("Preview edits without writing to disk (default: false)."),
          project_root: z.string().optional().describe("Optional Gleam project root directory."),
        },
        annotations: WRITE_ANNOTATIONS,
      },
      withToolErrorHandling(
        async ({
          action_id,
          file_path,
          title,
          symbol,
          line,
          column,
          end_line,
          end_column,
          dry_run,
          project_root,
        }) => {
          if (action_id === undefined && title === undefined) {
            throw new Error("Provide `action_id` (from gleam_code_actions) or `title` with `file_path`.");
          }

          if (action_id !== undefined) {
            const stored = storedActions.get(action_id);
            if (!stored) {
              throw new Error(
                `Unknown or expired action_id "${action_id}". Run gleam_code_actions again to get fresh action handles.`,
              );
            }
            const client = lspManager.getClient(stored.root);
            return client.withWorkspaceLock(async () => {
              // Re-sync and verify the document/workspace has not changed since listing.
              await client.syncWorkspace();
              const currentSnap = client.getDocumentSnapshot(stored.absFile);
              if (
                !currentSnap ||
                currentSnap.version !== stored.documentVersion ||
                client.workspaceRevision !== stored.workspaceRevision
              ) {
                storedActions.delete(action_id);
                throw new Error(
                  `Stale action_id "${action_id}": workspace changed since gleam_code_actions ran. Re-run gleam_code_actions.`,
                );
              }
              if (!stored.edit) {
                throw new Error(`Code action "${stored.title}" has no workspace edit to apply.`);
              }
              const summary = await applyWorkspaceEdit({
                edit: stored.edit,
                projectRoot: stored.root,
                client,
                dryRun: Boolean(dry_run),
                snapshots: stored.snapshots,
              });
              if (!dry_run && summary.changedFiles > 0) {
                storedActions.delete(action_id);
                symbolCache.clear();
              }
              return okJson({
                applied: !dry_run && summary.changedFiles > 0,
                actionTitle: stored.title,
                ...summary,
              });
            });
          }

          if (!file_path) {
            throw new Error("`file_path` is required when selecting a code action by `title`.");
          }

          const { root } = resolveProjectFile(file_path, project_root ?? defaultProjectRoot, {
            allowBuildPackages: false,
            mustExist: true,
            requireGleamExt: true,
          });
          const client = lspManager.getClient(root);

          return client.withWorkspaceLock(async () => {
            const {
              absolutePath,
              workspaceRevision: preRevision,
              snapshots: preSnapshots,
              content,
              resolved,
            } = await resolveTargetPosition({
              file_path,
              project_root: root,
              symbol,
              line,
              column,
            });

            const endPos = validateRangeEnd(
              content,
              resolved.line,
              resolved.column,
              end_line,
              end_column,
            );
            const range: LspRange = { start: resolved.position, end: endPos };
            const rangeDiags = client
              .getCachedDiagnostics(absolutePath)
              .filter((d) => rangesOverlap(d.range, range));
            const actions = await client.codeActions(absolutePath, range, rangeDiags, {
              skipSync: true,
            });
            if (client.workspaceRevision !== preRevision) {
              throw new Error(
                "Workspace changed while gleam lsp was computing code actions. Retry gleam_apply_code_action.",
              );
            }

            const titleNeedle = title!.toLowerCase();
            const exactMatches = actions.filter((a) => a.title === title);
            const subMatches =
              exactMatches.length > 0
                ? exactMatches
                : actions.filter((a) => a.title.toLowerCase().includes(titleNeedle));

            if (subMatches.length === 0) {
              throw new Error(
                `No matching code action found for title "${title}". Available actions: ${actions.map((a) => `"${a.title}"`).join(", ") || "(none)"}`,
              );
            }
            if (subMatches.length > 1) {
              throw new Error(
                `Ambiguous code action title "${title}" matches ${subMatches.length} actions: ${subMatches.map((a) => `"${a.title}"`).join(", ")}. Pass an exact title or action_id from gleam_code_actions.`,
              );
            }

            const chosen = subMatches[0]!;
            if (!chosen.edit) {
              throw new Error(`Code action "${chosen.title}" has no workspace edit to apply.`);
            }

            const summary = await applyWorkspaceEdit({
              edit: chosen.edit,
              projectRoot: root,
              client,
              dryRun: Boolean(dry_run),
              snapshots: preSnapshots,
            });
            if (!dry_run && summary.changedFiles > 0) {
              symbolCache.clear();
            }

            return okJson({
              applied: !dry_run && summary.changedFiles > 0,
              actionTitle: chosen.title,
              ...summary,
            });
          });
        },
      ),
    );

    // 14. gleam_format
    server.registerTool(
      "gleam_format",
      {
        title: "Gleam Format File",
        description:
          "Format a .gleam file using gleam lsp's built-in formatter. Validates file content against disk before writing and supports dry_run check mode.",
        inputSchema: {
          file_path: z.string().describe("Path to the .gleam file to format."),
          dry_run: z.boolean().optional().describe("Check if formatting changes are needed without writing (default: false)."),
          project_root: z.string().optional().describe("Optional Gleam project root directory."),
        },
        annotations: WRITE_ANNOTATIONS,
      },
      withToolErrorHandling(async ({ file_path, dry_run, project_root }) => {
        const { root, absolutePath, relativePath } = resolveProjectFile(
          file_path,
          project_root ?? defaultProjectRoot,
          { allowBuildPackages: false, mustExist: true, requireGleamExt: true },
        );
        const client = lspManager.getClient(root);

        return client.withWorkspaceLock(async () => {
          const preSnap = await client.syncFile(absolutePath);
          const preRevision = client.workspaceRevision;
          const { supported, snapshot, edits } = await client.formatting(absolutePath);
          if (!supported) {
            throw new Error("Installed gleam lsp does not advertise documentFormattingProvider.");
          }
          if (client.workspaceRevision !== preRevision || snapshot.content !== preSnap.content) {
            throw new Error(
              `Stale format result for ${relativePath}: workspace changed while formatting. Retry the operation.`,
            );
          }

          const formatted = applyTextEdits(snapshot.content, edits);
          const changed = formatted !== snapshot.content;
          const syncWarnings: string[] = [];

          if (changed && !dry_run) {
            const diskNow = fs.readFileSync(absolutePath, "utf8");
            if (diskNow !== snapshot.content) {
              throw new Error(
                `Stale format result for ${relativePath}: file changed on disk while formatting. Retry the operation.`,
              );
            }
            const summary = await applyWorkspaceEdit({
              edit: {
                changes: {
                  [snapshot.uri]: edits,
                },
              },
              projectRoot: root,
              client,
              dryRun: false,
              snapshots: new Map([[canonicalizePath(absolutePath), snapshot]]),
            });
            syncWarnings.push(...summary.syncWarnings);
            symbolCache.delete(canonicalizePath(absolutePath));
          }

          return okJson({
            file: relativePath,
            dryRun: Boolean(dry_run),
            changed,
            editCount: edits.length,
            syncWarnings,
          });
        });
      }),
    );
  }

  return {
    server,
    lspManager,
    close: async () => {
      symbolCache.clear();
      storedActions.clear();
      await lspManager.closeAll();
    },
  };
}

async function buildDefinitionResults(
  rawLocations: Array<Parameters<typeof extractLocationParts>[0]>,
  root: string,
  client: GleamLspClient,
  loadSymbols: (
    client: GleamLspClient,
    projectRoot: string,
    absFile: string,
    options?: { skipWorkspaceSync?: boolean },
  ) => Promise<{ snapshot: DocumentSnapshot; symbols: NormalizedSymbol[] }>,
) {
  const results = [];
  for (const loc of rawLocations) {
    const { uri, range } = extractLocationParts(loc);
    const absPath = uriToPath(uri);
    const relPath = relativeToRoot(root, absPath);
    const targetLine = range.start.line + 1;
    const targetCol = range.start.character + 1;
    const insideWorkspaceSource =
      isInsideDir(absPath, root) && !relPath.startsWith("build/") && relPath !== "build";

    let snippetInfo: { startLine: number; endLine: number; snippet: string } | undefined;
    if (fs.existsSync(absPath)) {
      let content: string;
      let symbols: NormalizedSymbol[] = [];
      if (insideWorkspaceSource) {
        const loaded = await loadSymbols(client, root, absPath, { skipWorkspaceSync: true });
        content = loaded.snapshot.content;
        symbols = loaded.symbols;
      } else {
        content = fs.readFileSync(absPath, "utf8");
      }
      snippetInfo = extractDefinitionSnippet(content, targetLine, symbols);
    }

    results.push({
      file: relPath,
      line: targetLine,
      column: targetCol,
      isDependency: !insideWorkspaceSource,
      snippetStartLine: snippetInfo?.startLine,
      snippetEndLine: snippetInfo?.endLine,
      snippet: snippetInfo?.snippet,
    });
  }
  return results;
}

function okJson(data: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(data, null, 2),
      },
    ],
  };
}

function withToolErrorHandling<TArgs>(
  handler: (args: TArgs) => Promise<ReturnType<typeof okJson>>,
) {
  return async (args: TArgs) => {
    try {
      return await handler(args);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        isError: true,
        content: [
          {
            type: "text" as const,
            text: message,
          },
        ],
      };
    }
  };
}

export { listProjectGleamFiles };
