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
  canonicalPathToUri,
  findGleamRoot,
  getGleamVersion,
  isInsideDir,
  listProjectGleamFiles,
  pathToUri,
  relativeToCanonicalRoot,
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

  const server = new McpServer(
    {
      name: "gleam-mcp",
      version: PACKAGE_VERSION,
    },
    {
      instructions:
        "Gleam LSP tools. Paths are relative to the project root; lines and columns are 1-based. For renames, call gleam_rename directly with file_path, symbol (function, type, variant, constant, or field name / Type/field), and new_name; pass check: true to verify compilation without an extra tool call.",
    },
  );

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
    options?: { skipWorkspaceSync?: boolean; alreadyCanonical?: boolean },
  ): Promise<{
    snapshot: DocumentSnapshot;
    symbols: NormalizedSymbol[];
    workspaceRevision: number;
    snapshots: Map<string, DocumentSnapshot>;
  }> {
    const canonFile = options?.alreadyCanonical ? absFile : canonicalizePath(absFile);
    if (!options?.skipWorkspaceSync) {
      await client.syncWorkspace();
    }
    const snapshot = await client.syncFile(canonFile, { alreadyCanonical: true });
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
      alreadyCanonical: true,
    });
    if (client.workspaceRevision !== preRev || freshSnapshot.workspaceRevision !== preRev) {
      throw new Error(
        "Workspace changed while gleam lsp was computing document symbols. Retry the operation.",
      );
    }
    const relFile = relativeToCanonicalRoot(projectRoot, canonFile);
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
    needSymbols?: boolean;
  }) {
    const { root, absolutePath, relativePath } = resolveProjectFile(
      args.file_path,
      args.project_root ?? defaultProjectRoot,
      { allowBuildPackages: false, mustExist: true, requireGleamExt: true },
    );
    const client = lspManager.getClient(root);
    const needSymbols = args.needSymbols ?? args.line === undefined;

    let snapshot: DocumentSnapshot;
    let symbols: NormalizedSymbol[];
    let workspaceRevision: number;
    let snapshots: Map<string, DocumentSnapshot>;

    if (needSymbols) {
      const loaded = await getNormalizedSymbols(client, root, absolutePath, {
        skipWorkspaceSync: args.skipWorkspaceSync ?? false,
        alreadyCanonical: true,
      });
      snapshot = loaded.snapshot;
      symbols = loaded.symbols;
      workspaceRevision = loaded.workspaceRevision;
      snapshots = loaded.snapshots;
      // Guard the microtask boundary between getNormalizedSymbols returning and this continuation.
      if (client.workspaceRevision !== workspaceRevision) {
        throw new Error(
          "Workspace changed while resolving symbol position. Retry the operation.",
        );
      }
    } else {
      if (!args.skipWorkspaceSync) {
        await client.syncWorkspace();
      }
      snapshot = await client.syncFile(absolutePath, { alreadyCanonical: true });
      workspaceRevision = client.workspaceRevision;
      if (snapshot.workspaceRevision !== workspaceRevision) {
        throw new Error(
          "Workspace changed while resolving symbol position. Retry the operation.",
        );
      }
      snapshots = client.getAllDocumentSnapshots();
      symbols = [];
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
      description: "Gleam version, workspace root, live LSP capabilities, and active fallback modes.",
      inputSchema: {
        project_root: z.string().optional().describe("Project root."),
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
        "List sorted symbols in a .gleam file with visibility, signatures, and lines. Pass symbol and include_body: true to read one body.",
      inputSchema: {
        file_path: z.string().describe("Path to .gleam file."),
        project_root: z.string().optional().describe("Project root."),
        visibility: z.enum(["all", "pub", "private"]).optional().describe("Visibility filter."),
        symbol: nonEmptySymbolSchema.describe("Symbol name or Type/Variant path."),
        include_body: z.boolean().optional().describe("Include declaration source."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    withToolErrorHandling(async ({ file_path, project_root, visibility, symbol, include_body }) => {
      const { root, absolutePath, relativePath } = resolveProjectFile(
        file_path,
        project_root ?? defaultProjectRoot,
        { allowBuildPackages: true, mustExist: true, requireGleamExt: true },
      );
      const client = lspManager.getClient(root);
      const { snapshot, symbols } = await getNormalizedSymbols(client, root, absolutePath, {
        alreadyCanonical: true,
      });

      let selected: NormalizedSymbol[];
      if (symbol !== undefined) {
        const flat = flattenSymbols(symbols);
        const exactPath = flat.filter((s) => s.namePath === symbol);
        selected = exactPath.length > 0 ? exactPath : flat.filter((s) => s.name === symbol);
        if (visibility && visibility !== "all") {
          selected = selected.filter((s) => s.visibility === visibility);
        }
      } else {
        selected =
          !visibility || visibility === "all"
            ? symbols
            : symbols.filter((s) => s.visibility === visibility);
      }

      const lines = include_body ? splitLines(snapshot.content) : undefined;
      const includeNestedPath = symbol !== undefined;
      const formatted = selected.map((s) =>
        formatOutlineSymbol(s, lines, includeNestedPath),
      );

      return okJson({
        file: relativePath,
        count: formatted.length,
        symbols: formatted,
      });
    }),
  );

  // 3. gleam_workspace_symbols
  server.registerTool(
    "gleam_workspace_symbols",
    {
      title: "Gleam Workspace Symbols",
      description: "Search symbols across the Gleam project by name, Type/Variant path, or file.",
      inputSchema: {
        query: z.string().describe("Case-insensitive substring (empty lists all)."),
        project_root: z.string().optional().describe("Project root."),
        kind: z
          .enum(["Function", "Type", "TypeAlias", "Variant", "Field", "Constant"])
          .optional()
          .describe("Kind filter."),
        visibility: z.enum(["all", "pub", "private"]).optional().describe("Visibility filter."),
        limit: z.number().int().min(1).max(200).optional().describe("Max results (default 50)."),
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
          const relFile = relativeToCanonicalRoot(root, absPath);
          const startLine0 = s.location.range.start.line;
          const endLine0 = s.location.range.end.line;
          const startLine1 = startLine0 + 1;

          let flatDocSyms = docSymsCache.get(absPath);
          if (!flatDocSyms) {
            if (fs.existsSync(absPath) && isInsideDir(absPath, root)) {
              const loaded = await getNormalizedSymbols(client, root, absPath, {
                skipWorkspaceSync: true,
                alreadyCanonical: true,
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
            ...(namePath !== s.name ? { namePath } : {}),
            kind: normKind,
            visibility: vis,
            ...(matchedDocSym?.signature ? { signature: matchedDocSym.signature } : {}),
            file: relFile,
            line: matchedDocSym?.selectionLine ?? startLine1,
            column: matchedDocSym?.selectionColumn ?? s.location.range.start.character + 1,
          });
        }

        return okJson({
          mode: "native-lsp",
          totalMatches: normalizedNative.length,
          ...(normalizedNative.length > maxResults ? { truncated: true } : {}),
          symbols: normalizedNative.slice(0, maxResults),
        });
      }

      const files = await client.syncWorkspace();
      const queryTokens = queryLower ? queryLower.split("/").filter(Boolean) : [];
      const candidateFiles =
        queryTokens.length === 0
          ? files
          : files.filter((file) => {
              const relLower = relativeToCanonicalRoot(root, file).toLowerCase();
              if (queryTokens.every((tok) => relLower.includes(tok))) {
                return true;
              }
              const contentLower = (client.getOpenDocumentContent(file) ?? "").toLowerCase();
              return queryTokens.every((tok) => contentLower.includes(tok));
            });

      const loadedFiles = await Promise.all(
        candidateFiles.map((file) =>
          getNormalizedSymbols(client, root, file, {
            skipWorkspaceSync: true,
            alreadyCanonical: true,
          }),
        ),
      );

      const all: NormalizedSymbol[] = [];
      for (const { symbols } of loadedFiles) {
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
        totalMatches: matched.length,
        ...(matched.length > maxResults ? { truncated: true } : {}),
        symbols: matched.slice(0, maxResults).map((s) => ({
          name: s.name,
          ...(s.namePath !== s.name ? { namePath: s.namePath } : {}),
          kind: s.kind,
          visibility: s.visibility,
          ...(s.signature ? { signature: s.signature } : {}),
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
        "Jump to a symbol's definition with its snippet, including installed packages in build/packages.",
      inputSchema: {
        file_path: z.string().describe("Path to .gleam file."),
        symbol: nonEmptySymbolSchema.describe("Identifier or qualified call (e.g. `path.add`)."),
        line: z.number().int().min(1).optional().describe("1-based line."),
        column: z.number().int().min(1).optional().describe("1-based column."),
        project_root: z.string().optional().describe("Project root."),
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
        alreadyCanonical: true,
      });
      const definitions = await buildDefinitionResults(
        rawLocations,
        root,
        client,
        getNormalizedSymbols,
      );

      return okJson({
        count: definitions.length,
        definitions,
      });
    }),
  );

  // 5. gleam_type_definition
  server.registerTool(
    "gleam_type_definition",
    {
      title: "Gleam Type Definition",
      description: "Jump from a value, field, or expression to its type definition.",
      inputSchema: {
        file_path: z.string().describe("Path to .gleam file."),
        symbol: nonEmptySymbolSchema.describe("Identifier or expression."),
        line: z.number().int().min(1).optional().describe("1-based line."),
        column: z.number().int().min(1).optional().describe("1-based column."),
        project_root: z.string().optional().describe("Project root."),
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
        alreadyCanonical: true,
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
      description: "Get the inferred Gleam type signature and doc comment for a symbol.",
      inputSchema: {
        file_path: z.string().describe("Path to .gleam file."),
        symbol: nonEmptySymbolSchema.describe("Identifier or qualified expression."),
        line: z.number().int().min(1).optional().describe("1-based line."),
        column: z.number().int().min(1).optional().describe("1-based column."),
        project_root: z.string().optional().describe("Project root."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    withToolErrorHandling(async ({ file_path, symbol, line, column, project_root }) => {
      const { absolutePath, client, resolved } = await resolveTargetPosition({
        file_path,
        project_root,
        symbol,
        line,
        column,
      });

      const hover = await client.hover(absolutePath, resolved.position, {
        skipSync: true,
        alreadyCanonical: true,
      });
      if (!hover) {
        return okJson({ found: false });
      }

      const formatted = formatHover(hover);
      return okJson({
        found: true,
        ...(formatted.type !== undefined ? { type: formatted.type } : {}),
        ...(formatted.docs !== undefined ? { docs: formatted.docs } : {}),
      });
    }),
  );

  // 7. gleam_references
  server.registerTool(
    "gleam_references",
    {
      title: "Gleam Find References",
      description:
        "Find all cross-file references to a Gleam symbol (including imports and tests) with enclosing symbol context.",
      inputSchema: {
        file_path: z.string().describe("Path to .gleam file."),
        symbol: nonEmptySymbolSchema.describe("Symbol name or Type/Variant path."),
        line: z.number().int().min(1).optional().describe("1-based line."),
        column: z.number().int().min(1).optional().describe("1-based column."),
        include_declaration: z.boolean().optional().describe("Include declaration (default true)."),
        limit: z.number().int().min(1).max(500).optional().describe("Max entries (default 200)."),
        project_root: z.string().optional().describe("Project root."),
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
            needSymbols: true,
          });

        // Pipeline references + definition concurrently (gleam lsp ignores includeDeclaration=false).
        const [rawRefs, declLocations] = await Promise.all([
          client.references(absolutePath, resolved.position, includeDeclaration, {
            skipSync: true,
            alreadyCanonical: true,
          }),
          client.definition(absolutePath, resolved.position, {
            skipSync: true,
            alreadyCanonical: true,
          }),
        ]);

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

        const queryUri = canonicalPathToUri(absolutePath);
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
                alreadyCanonical: true,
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

        const keptRefs: Array<{ refAbs: string; ref: (typeof rawRefs)[number]; isDeclaration: boolean }> = [];
        const uniqueFiles = new Set<string>();

        for (const ref of rawRefs) {
          const refAbs = uriToPath(ref.uri);
          if (!fs.existsSync(refAbs)) {
            continue;
          }
          const refCanonUri = canonicalPathToUri(refAbs);
          const declRanges = declRangesByUri.get(refCanonUri) ?? [];
          const isDeclaration = declRanges.some((dr) => rangesOverlap(ref.range, dr));
          if (!includeDeclaration && isDeclaration) {
            continue;
          }
          keptRefs.push({ refAbs, ref, isDeclaration });
          uniqueFiles.add(refAbs);
        }

        const fileCache = new Map<string, { lines: string[]; symbols: NormalizedSymbol[] }>();
        await Promise.all(
          Array.from(uniqueFiles).map(async (refAbs) => {
            const loaded = await getNormalizedSymbols(client, root, refAbs, {
              skipWorkspaceSync: true,
              alreadyCanonical: true,
            });
            fileCache.set(refAbs, {
              lines: splitLines(loaded.snapshot.content),
              symbols: loaded.symbols,
            });
          }),
        );

        const entries: ReferenceEntry[] = [];
        for (const { refAbs, ref, isDeclaration } of keptRefs) {
          const info = fileCache.get(refAbs)!;
          const line1 = ref.range.start.line + 1;
          const col1 = ref.range.start.character + 1;
          const lineText = info.lines[ref.range.start.line] ?? "";
          const importFlag = isLineInImport(info.lines, ref.range.start.line);
          const enclosing = importFlag
            ? undefined
            : findEnclosingSymbol(info.symbols, line1, col1)?.namePath;

          entries.push({
            file: relativeToCanonicalRoot(root, refAbs),
            line: line1,
            column: col1,
            ...(enclosing !== undefined ? { enclosingSymbol: enclosing } : {}),
            ...(importFlag ? { isImport: true as const } : {}),
            ...(isDeclaration ? { isDeclaration: true as const } : {}),
            lineText: lineText.trim(),
          });
        }

        entries.sort(
          (a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column,
        );

        const truncated = entries.length > maxResults;
        const page = entries.slice(0, maxResults);

        return okJson({
          totalMatches: entries.length,
          ...(truncated ? { truncated: true } : {}),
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
        "Run compiler diagnostics for the project or one file (offline by default). Pass target='all' to check both Erlang and JavaScript.",
      inputSchema: {
        project_root: z.string().optional().describe("Project root."),
        file_path: z.string().optional().describe("Filter diagnostics to one .gleam file."),
        target: z
          .enum(["erlang", "javascript", "all"])
          .optional()
          .describe("Compilation target (erlang, javascript, or all)."),
        allow_network: z.boolean().optional().describe("Allow downloading missing Hex deps (default false)."),
        limit: z.number().int().min(1).max(200).optional().describe("Max diagnostics (default 100)."),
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
        mode: res.mode,
        ok: res.ok,
        projectOk: res.projectOk,
        durationMs: res.durationMs,
        errorCount: res.diagnostics.filter((d) => d.severity === "error").length,
        warningCount: res.diagnostics.filter((d) => d.severity === "warning").length,
        ...(absFile !== undefined
          ? {
              otherFilesErrorCount: res.otherFilesErrorCount,
              otherFilesWarningCount: res.otherFilesWarningCount,
            }
          : {}),
        totalDiagnostics: res.diagnostics.length,
        ...(truncated ? { truncated: true } : {}),
        diagnostics: page,
      });
    }),
  );

  // 9. gleam_code_actions
  server.registerTool(
    "gleam_code_actions",
    {
      title: "Gleam Code Actions",
      description: "List LSP quick fixes and refactors at a position or range with version-bound action_id handles.",
      inputSchema: {
        file_path: z.string().describe("Path to .gleam file."),
        symbol: nonEmptySymbolSchema.describe("Target symbol."),
        line: z.number().int().min(1).optional().describe("Start line."),
        column: z.number().int().min(1).optional().describe("Start column."),
        end_line: z.number().int().min(1).optional().describe("End line."),
        end_column: z.number().int().min(1).optional().describe("End column."),
        project_root: z.string().optional().describe("Project root."),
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
          alreadyCanonical: true,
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
            ...(a.kind !== undefined ? { kind: a.kind } : {}),
            ...(a.isPreferred ? { isPreferred: true } : {}),
            hasEdit: Boolean(a.edit),
          };
        });

        return okJson({
          file: relativePath,
          documentVersion: snapshot.version,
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
      description: "List declared and offline-installed packages (build/packages and local deps) with module lists.",
      inputSchema: {
        project_root: z.string().optional().describe("Project root."),
        include_modules: z.boolean().optional().describe("Include module lists (default true)."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    withToolErrorHandling(async ({ project_root, include_modules }) => {
      const root = resolveRoot(project_root);
      const showModules = include_modules ?? true;
      const packages = listInstalledPackages(root);
      return okJson({
        count: packages.length,
        packages: packages.map((p) => ({
          name: p.name,
          ...(p.version !== undefined ? { version: p.version } : {}),
          source: p.source,
          ...(p.isDev ? { isDev: true } : {}),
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
      title: "Gleam Package API Search",
      description: "Search public APIs and docs across installed packages in build/packages offline.",
      inputSchema: {
        query: z.string().optional().describe("Substring match on package, module, symbol, or docs."),
        package_name: z.string().optional().describe("Package filter."),
        module_name: z.string().optional().describe("Module filter."),
        kind: z
          .enum(["function", "type", "opaque_type", "type_alias", "constant"])
          .optional()
          .describe("Kind filter."),
        limit: z.number().int().min(1).max(200).optional().describe("Max results (default 40)."),
        project_root: z.string().optional().describe("Project root."),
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
        packagesSearched: res.packagesSearched,
        modulesSearched: res.modulesSearched,
        ...(res.moduleDocs !== undefined ? { moduleDocs: res.moduleDocs } : {}),
        count: res.results.length,
        ...(res.truncated ? { truncated: true } : {}),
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
          "Rename a Gleam symbol and all workspace references (src/, test/, imports) via gleam lsp, preserving comments, formatting, and unrelated symbols. Pass file_path, symbol ('add', 'Subtree', or 'Type/Variant'), and new_name directly; line/column are optional.",
        inputSchema: {
          file_path: z.string().describe("Path to .gleam file."),
          new_name: z.string().trim().min(1).describe("New identifier name."),
          symbol: nonEmptySymbolSchema.describe("Symbol name (e.g. 'add', 'Subtree') or 'Type/Variant' if ambiguous."),
          line: z.number().int().min(1).optional().describe("1-based line (optional)."),
          column: z.number().int().min(1).optional().describe("1-based column (optional)."),
          dry_run: z.boolean().optional().describe("Preview without writing."),
          check: z.boolean().optional().describe("Run compiler check after applying."),
          project_root: z.string().optional().describe("Project root."),
        },
        annotations: WRITE_ANNOTATIONS,
      },
      withToolErrorHandling(
        async ({ file_path, new_name, symbol, line, column, dry_run, check, project_root }) => {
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
              alreadyCanonical: true,
            });
            if (client.workspaceRevision !== preRevision) {
              throw new Error(
                "Workspace changed while gleam lsp was preparing rename. Retry gleam_rename.",
              );
            }
            const renameCap = client.capabilities.renameProvider;
            if (typeof renameCap === "object" && renameCap?.prepareProvider && prepared === null) {
              throw new Error(
                `Symbol at ${relativeToCanonicalRoot(root, absolutePath)}:${resolved.line}:${resolved.column} cannot be renamed.`,
              );
            }

            const edit = await client.rename(absolutePath, resolved.position, new_name, {
              skipSync: true,
              alreadyCanonical: true,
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

            const isDryRun = Boolean(dry_run);
            const summary = await applyWorkspaceEdit({
              edit,
              projectRoot: root,
              client,
              dryRun: isDryRun,
              snapshots,
              includePreview: isDryRun,
            });
            if (!isDryRun && summary.changedFiles > 0) {
              symbolCache.clear();
            }

            let diagnosticsSummary:
              | {
                  ok: boolean;
                  errorCount?: number;
                  warningCount?: number;
                  diagnostics?: unknown[];
                  error?: string;
                }
              | undefined;
            if (check && !isDryRun) {
              try {
                const diag = await runDiagnostics({
                  client,
                  gleamBin,
                  projectRoot: root,
                  allowNetwork: false,
                });
                const errorCount = diag.diagnostics.filter((d) => d.severity === "error").length;
                const warningCount = diag.diagnostics.filter((d) => d.severity === "warning").length;
                diagnosticsSummary = {
                  ok: diag.projectOk,
                  errorCount,
                  warningCount,
                  ...(diag.diagnostics.length > 0 ? { diagnostics: diag.diagnostics.slice(0, 20) } : {}),
                };
              } catch (diagErr) {
                diagnosticsSummary = {
                  ok: false,
                  error: diagErr instanceof Error ? diagErr.message : String(diagErr),
                };
              }
            }

            const compactFiles = isDryRun
              ? summary.files.map((f) => ({
                  file: f.file,
                  editCount: f.editCount,
                  lines: (f.preview ?? []).map((p) => p.startLine),
                }))
              : summary.files.map((f) => ({
                  file: f.file,
                  editCount: f.editCount,
                }));

            return okJson({
              renamed: !isDryRun && summary.changedFiles > 0,
              newName: new_name,
              ...(isDryRun ? { dryRun: true } : {}),
              changedFiles: summary.changedFiles,
              totalEdits: summary.totalEdits,
              files: compactFiles,
              ...(summary.syncWarnings.length > 0 ? { syncWarnings: summary.syncWarnings } : {}),
              ...(diagnosticsSummary ? { diagnostics: diagnosticsSummary } : {}),
            });
          });
        },
      ),
    );

    // 13. gleam_apply_code_action
    server.registerTool(
      "gleam_apply_code_action",
      {
        title: "Gleam Apply Code Action",
        description: "Apply a code action by action_id from gleam_code_actions or unique title.",
        inputSchema: {
          action_id: z.string().trim().min(1).optional().describe("Handle from gleam_code_actions."),
          file_path: z.string().optional().describe("Path to .gleam file (title mode)."),
          title: z.string().trim().min(1).optional().describe("Exact or unique action title."),
          symbol: nonEmptySymbolSchema.describe("Target symbol."),
          line: z.number().int().min(1).optional().describe("Start line."),
          column: z.number().int().min(1).optional().describe("Start column."),
          end_line: z.number().int().min(1).optional().describe("End line."),
          end_column: z.number().int().min(1).optional().describe("End column."),
          dry_run: z.boolean().optional().describe("Preview without writing."),
          project_root: z.string().optional().describe("Project root."),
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

          const isDryRun = Boolean(dry_run);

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
              const currentSnap = client.getDocumentSnapshot(stored.absFile, {
                alreadyCanonical: true,
              });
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
                dryRun: isDryRun,
                snapshots: stored.snapshots,
                includePreview: isDryRun,
              });
              if (!isDryRun && summary.changedFiles > 0) {
                storedActions.delete(action_id);
                symbolCache.clear();
              }
              return okJson({
                applied: !isDryRun && summary.changedFiles > 0,
                actionTitle: stored.title,
                ...(isDryRun ? { dryRun: true } : {}),
                changedFiles: summary.changedFiles,
                totalEdits: summary.totalEdits,
                files: summary.files,
                ...(summary.syncWarnings.length > 0 ? { syncWarnings: summary.syncWarnings } : {}),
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
              alreadyCanonical: true,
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
              dryRun: isDryRun,
              snapshots: preSnapshots,
              includePreview: isDryRun,
            });
            if (!isDryRun && summary.changedFiles > 0) {
              symbolCache.clear();
            }

            return okJson({
              applied: !isDryRun && summary.changedFiles > 0,
              actionTitle: chosen.title,
              ...(isDryRun ? { dryRun: true } : {}),
              changedFiles: summary.changedFiles,
              totalEdits: summary.totalEdits,
              files: summary.files,
              ...(summary.syncWarnings.length > 0 ? { syncWarnings: summary.syncWarnings } : {}),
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
        description: "Format a .gleam file with gleam lsp's built-in formatter.",
        inputSchema: {
          file_path: z.string().describe("Path to .gleam file."),
          dry_run: z.boolean().optional().describe("Check formatting without writing (default false)."),
          project_root: z.string().optional().describe("Project root."),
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
          const preSnap = await client.syncFile(absolutePath, { alreadyCanonical: true });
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
              snapshots: new Map([[absolutePath, snapshot]]),
              includePreview: false,
            });
            syncWarnings.push(...summary.syncWarnings);
            symbolCache.delete(absolutePath);
          }

          return okJson({
            file: relativePath,
            ...(dry_run ? { dryRun: true } : {}),
            changed,
            editCount: edits.length,
            ...(syncWarnings.length > 0 ? { syncWarnings } : {}),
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

interface CompactOutlineSymbol {
  name: string;
  namePath?: string;
  kind: string;
  visibility?: string;
  signature?: string;
  line: number;
  endLine?: number;
  body?: string;
  children?: CompactOutlineSymbol[];
}

function formatOutlineSymbol(
  sym: NormalizedSymbol,
  lines: string[] | undefined,
  includeNestedPath: boolean,
): CompactOutlineSymbol {
  const out: CompactOutlineSymbol = {
    name: sym.name,
    kind: sym.kind,
    line: sym.selectionLine,
  };
  if (includeNestedPath && sym.namePath !== sym.name) {
    out.namePath = sym.namePath;
  }
  if (sym.visibility !== "unknown") {
    out.visibility = sym.visibility;
  }
  if (sym.signature !== undefined && sym.signature.length > 0) {
    out.signature = sym.signature;
  }
  if (sym.endLine !== sym.selectionLine) {
    out.endLine = sym.endLine;
  }
  if (lines !== undefined) {
    const startIdx = Math.max(0, sym.startLine - 1);
    const endIdx = Math.min(lines.length, sym.endLine);
    out.body = lines.slice(startIdx, endIdx).join("\n");
  }
  if (sym.children.length > 0) {
    out.children = sym.children.map((c) => formatOutlineSymbol(c, undefined, false));
  }
  return out;
}

async function buildDefinitionResults(
  rawLocations: Array<Parameters<typeof extractLocationParts>[0]>,
  root: string,
  client: GleamLspClient,
  loadSymbols: (
    client: GleamLspClient,
    projectRoot: string,
    absFile: string,
    options?: { skipWorkspaceSync?: boolean; alreadyCanonical?: boolean },
  ) => Promise<{ snapshot: DocumentSnapshot; symbols: NormalizedSymbol[] }>,
) {
  const results = [];
  for (const loc of rawLocations) {
    const { uri, range } = extractLocationParts(loc);
    const absPath = uriToPath(uri);
    const relPath = relativeToCanonicalRoot(root, absPath);
    const targetLine = range.start.line + 1;
    const targetCol = range.start.character + 1;
    const insideWorkspaceSource =
      isInsideDir(absPath, root) && !relPath.startsWith("build/") && relPath !== "build";

    let snippetInfo: { startLine: number; endLine: number; snippet: string } | undefined;
    if (fs.existsSync(absPath)) {
      let content: string;
      let symbols: NormalizedSymbol[] = [];
      if (insideWorkspaceSource) {
        const loaded = await loadSymbols(client, root, absPath, {
          skipWorkspaceSync: true,
          alreadyCanonical: true,
        });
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
      ...(insideWorkspaceSource ? {} : { isDependency: true }),
      ...(snippetInfo
        ? {
            snippetStartLine: snippetInfo.startLine,
            snippetEndLine: snippetInfo.endLine,
            snippet: snippetInfo.snippet,
          }
        : {}),
    });
  }
  return results;
}

function okJson(data: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(data),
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
