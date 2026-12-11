import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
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
  server: Server;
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

const INSTRUCTIONS_RW =
  "Call gleam_rename as your FIRST tool call for any Gleam rename (do NOT Read, Grep, or call symbols/references/dry_run first). " +
  "Pass file_path, symbol (function, type, variant, constant, field name, or Type/field), and new_name; one call atomically updates every Gleam reference across src/ and test/ without changing comments or formatting. " +
  "Then skip git diff/grep; run the compiler check once (or pass check: true) and stop if it passes. " +
  "Use gleam_query for read-only lookups and gleam_edit for format or apply_code_action.";

const INSTRUCTIONS_RO =
  "Gleam LSP read-only (relative or absolute paths, 1-based line/column). " +
  "Use gleam_query for symbols, workspace_symbols, definition, type_definition, hover, references, diagnostics, code_actions, packages, package_search, server_info, and help.";

const DISPATCH_SCHEMA = {
  type: "object",
  properties: {
    action: { type: "string" },
    params: { type: "object" },
  },
  required: ["action"],
} as const;

const RENAME_TOOL_DEF = {
  name: "gleam_rename",
  description:
    "Type-aware project-wide rename for Gleam function, type, variant, constant, or record field.",
  inputSchema: {
    type: "object",
    properties: {
      file_path: { type: "string" },
      symbol: { type: "string" },
      new_name: { type: "string" },
      line: { type: "integer" },
      column: { type: "integer" },
      dry_run: { type: "boolean" },
      check: { type: "boolean" },
      project_root: { type: "string" },
    },
    required: ["file_path", "new_name"],
  },
  annotations: WRITE_ANNOTATIONS,
};

const QUERY_TOOL_DEF = {
  name: "gleam_query",
  description:
    "Read-only Gleam LSP queries (1-based line/column): symbols, workspace_symbols, definition, type_definition, hover, references, diagnostics, code_actions, packages, package_search, server_info, help(action?).",
  inputSchema: DISPATCH_SCHEMA,
  annotations: READ_ONLY_ANNOTATIONS,
};

const EDIT_TOOL_DEF = {
  name: "gleam_edit",
  description: "Other Gleam file edits: format, apply_code_action, help(action?).",
  inputSchema: DISPATCH_SCHEMA,
  annotations: WRITE_ANNOTATIONS,
};

const QUERY_HELP: Record<string, string> = {
  server_info: "server_info(project_root?) -> Gleam version, root, live LSP capabilities, and fallback modes.",
  symbols: "symbols(file_path, visibility?, symbol?, include_body?, project_root?) -> Sorted symbols with visibility, signatures, and lines; pass symbol + include_body:true to read one declaration.",
  workspace_symbols: "workspace_symbols(query, kind?, visibility?, limit?, project_root?) -> Project-wide symbol search.",
  definition: "definition(file_path, symbol?, line?, column?, project_root?) -> Go to definition with snippet, including build/packages.",
  type_definition: "type_definition(file_path, symbol?, line?, column?, project_root?) -> Go to type definition for a value or expression.",
  hover: "hover(file_path, symbol?, line?, column?, project_root?) -> Inferred type signature and doc comment.",
  references: "references(file_path, symbol?, line?, column?, include_declaration?, limit?, project_root?) -> Cross-file references keeping imports.",
  diagnostics: "diagnostics(file_path?, target?, allow_network?, limit?, project_root?) -> Offline compiler check; target: erlang|javascript|all.",
  code_actions: "code_actions(file_path, symbol?, line?, column?, end_line?, end_column?, project_root?) -> Quick fixes/refactors with version-bound action_id handles.",
  packages: "packages(include_modules?, project_root?) -> Declared and offline-installed packages with modules.",
  package_search: "package_search(query?, package_name?, module_name?, kind?, limit?, project_root?) -> Offline API/doc search in build/packages.",
};

const EDIT_HELP: Record<string, string> = {
  format: "format(file_path, dry_run?, project_root?) -> Format a .gleam file via gleam lsp.",
  apply_code_action: "apply_code_action(action_id?, file_path?, title?, symbol?, line?, column?, end_line?, end_column?, dry_run?, project_root?) -> Apply a code action by action_id or unique title.",
};

const nonEmptySymbolSchema = z
  .string()
  .trim()
  .min(1, "symbol must be a non-empty string")
  .optional();

const serverInfoSchema = z.object({
  project_root: z.string().optional(),
});

const symbolsSchema = z.object({
  file_path: z.string(),
  project_root: z.string().optional(),
  visibility: z.enum(["all", "pub", "private"]).optional(),
  symbol: nonEmptySymbolSchema,
  include_body: z.boolean().optional(),
});

const workspaceSymbolsSchema = z.object({
  query: z.string(),
  project_root: z.string().optional(),
  kind: z.enum(["Function", "Type", "TypeAlias", "Variant", "Field", "Constant"]).optional(),
  visibility: z.enum(["all", "pub", "private"]).optional(),
  limit: z.number().int().min(1).max(200).optional(),
});

const positionSchema = z.object({
  file_path: z.string(),
  symbol: nonEmptySymbolSchema,
  line: z.number().int().min(1).optional(),
  column: z.number().int().min(1).optional(),
  project_root: z.string().optional(),
});

const referencesSchema = positionSchema.extend({
  include_declaration: z.boolean().optional(),
  limit: z.number().int().min(1).max(500).optional(),
});

const diagnosticsSchema = z.object({
  project_root: z.string().optional(),
  file_path: z.string().optional(),
  target: z.enum(["erlang", "javascript", "all"]).optional(),
  allow_network: z.boolean().optional(),
  limit: z.number().int().min(1).max(200).optional(),
});

const codeActionsSchema = positionSchema.extend({
  end_line: z.number().int().min(1).optional(),
  end_column: z.number().int().min(1).optional(),
});

const packagesSchema = z.object({
  project_root: z.string().optional(),
  include_modules: z.boolean().optional(),
});

const packageSearchSchema = z.object({
  query: z.string().optional(),
  package_name: z.string().optional(),
  module_name: z.string().optional(),
  kind: z.enum(["function", "type", "opaque_type", "type_alias", "constant"]).optional(),
  limit: z.number().int().min(1).max(200).optional(),
  project_root: z.string().optional(),
});

const renameSchema = positionSchema.extend({
  new_name: z.string().trim().min(1, "new_name must be a non-empty string"),
  dry_run: z.boolean().optional(),
  check: z.boolean().optional(),
});

const applyCodeActionSchema = z.object({
  action_id: z.string().trim().min(1).optional(),
  file_path: z.string().optional(),
  title: z.string().trim().min(1).optional(),
  symbol: nonEmptySymbolSchema,
  line: z.number().int().min(1).optional(),
  column: z.number().int().min(1).optional(),
  end_line: z.number().int().min(1).optional(),
  end_column: z.number().int().min(1).optional(),
  dry_run: z.boolean().optional(),
  project_root: z.string().optional(),
});

const formatSchema = z.object({
  file_path: z.string(),
  dry_run: z.boolean().optional(),
  project_root: z.string().optional(),
});

const dispatchArgsSchema = z
  .object({
    action: z.string().trim().min(1, "action must be a non-empty string"),
    params: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();

function extractActionParams(raw: unknown): { action: string; params: Record<string, unknown> } {
  const parsed = dispatchArgsSchema.parse(raw ?? {});
  const { action, params, ...rest } = parsed;
  return {
    action,
    params: { ...rest, ...(params ?? {}) },
  };
}

function normalizeRenameArgs(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const obj = { ...(raw as Record<string, unknown>) };
  if (obj["file_path"] === undefined && typeof obj["file"] === "string") {
    obj["file_path"] = obj["file"];
  }
  if (obj["symbol"] === undefined && typeof obj["old_name"] === "string") {
    obj["symbol"] = obj["old_name"];
  }
  return obj;
}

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

  const server = new Server(
    {
      name: "gleam-mcp",
      version: PACKAGE_VERSION,
    },
    {
      capabilities: {
        tools: {},
      },
      instructions: readOnly ? INSTRUCTIONS_RO : INSTRUCTIONS_RW,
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

  async function getNormalizedSymbols(
    client: GleamLspClient,
    projectRoot: string,
    absFile: string,
    opts?: { skipWorkspaceSync?: boolean; alreadyCanonical?: boolean },
  ): Promise<{
    snapshot: DocumentSnapshot;
    symbols: NormalizedSymbol[];
    workspaceRevision: number;
    snapshots: Map<string, DocumentSnapshot>;
  }> {
    const canonFile = opts?.alreadyCanonical ? absFile : canonicalizePath(absFile);
    if (!opts?.skipWorkspaceSync) {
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

  async function handleServerInfo(raw: unknown) {
    const { project_root } = serverInfoSchema.parse(raw);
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
  }

  async function handleSymbols(raw: unknown) {
    const { file_path, project_root, visibility, symbol, include_body } = symbolsSchema.parse(raw);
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
    const formatted = selected.map((s) => formatOutlineSymbol(s, lines, includeNestedPath));

    return okJson({
      file: relativePath,
      count: formatted.length,
      symbols: formatted,
    });
  }

  async function handleWorkspaceSymbols(raw: unknown) {
    const { query, project_root, kind, visibility, limit } = workspaceSymbolsSchema.parse(raw);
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
  }

  async function handleDefinition(raw: unknown) {
    const { file_path, symbol, line, column, project_root } = positionSchema.parse(raw);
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
  }

  async function handleTypeDefinition(raw: unknown) {
    const { file_path, symbol, line, column, project_root } = positionSchema.parse(raw);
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
  }

  async function handleHover(raw: unknown) {
    const { file_path, symbol, line, column, project_root } = positionSchema.parse(raw);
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
  }

  async function handleReferences(raw: unknown) {
    const { file_path, symbol, line, column, include_declaration, limit, project_root } =
      referencesSchema.parse(raw);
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
  }

  async function handleDiagnostics(raw: unknown) {
    const { project_root, file_path, target, allow_network, limit } = diagnosticsSchema.parse(raw);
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
  }

  async function handleCodeActions(raw: unknown) {
    const { file_path, symbol, line, column, end_line, end_column, project_root } =
      codeActionsSchema.parse(raw);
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
        "Workspace changed while gleam lsp was computing code actions. Retry code_actions.",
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
  }

  async function handlePackages(raw: unknown) {
    const { project_root, include_modules } = packagesSchema.parse(raw);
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
  }

  async function handlePackageSearch(raw: unknown) {
    const { query, package_name, module_name, kind, limit, project_root } =
      packageSearchSchema.parse(raw);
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
  }

  async function handleRename(raw: unknown) {
    const { file_path, new_name, symbol, line, column, dry_run, check, project_root } =
      renameSchema.parse(normalizeRenameArgs(raw));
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
  }

  async function handleApplyCodeAction(raw: unknown) {
    const {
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
    } = applyCodeActionSchema.parse(raw);

    if (action_id === undefined && title === undefined) {
      throw new Error("Provide `action_id` (from code_actions) or `title` with `file_path`.");
    }

    const isDryRun = Boolean(dry_run);

    if (action_id !== undefined) {
      const stored = storedActions.get(action_id);
      if (!stored) {
        throw new Error(
          `Unknown or expired action_id "${action_id}". Run code_actions again to get fresh action handles.`,
        );
      }
      const client = lspManager.getClient(stored.root);
      return client.withWorkspaceLock(async () => {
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
            `Stale action_id "${action_id}": workspace changed since code_actions ran. Re-run code_actions.`,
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
          "Workspace changed while gleam lsp was computing code actions. Retry apply_code_action.",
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
          `Ambiguous code action title "${title}" matches ${subMatches.length} actions: ${subMatches.map((a) => `"${a.title}"`).join(", ")}. Pass an exact title or action_id from code_actions.`,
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
  }

  async function handleFormat(raw: unknown) {
    const { file_path, dry_run, project_root } = formatSchema.parse(raw);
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
  }

  function handleHelp(catalog: Record<string, string>, params: Record<string, unknown>) {
    const target = typeof params["action"] === "string" ? params["action"].trim() : undefined;
    if (target) {
      const line = catalog[target];
      if (!line) {
        throw new Error(`Unknown action "${target}". Available: ${Object.keys(catalog).join(", ")}.`);
      }
      return okJson({ action: target, help: line });
    }
    return okJson({ actions: catalog });
  }

  const queryHandlers: Record<string, (params: Record<string, unknown>) => Promise<ReturnType<typeof okJson>>> = {
    server_info: handleServerInfo,
    symbols: handleSymbols,
    workspace_symbols: handleWorkspaceSymbols,
    definition: handleDefinition,
    type_definition: handleTypeDefinition,
    hover: handleHover,
    references: handleReferences,
    diagnostics: handleDiagnostics,
    code_actions: handleCodeActions,
    packages: handlePackages,
    package_search: handlePackageSearch,
    help: async (params) => handleHelp(QUERY_HELP, params),
  };

  const editHandlers: Record<string, (params: Record<string, unknown>) => Promise<ReturnType<typeof okJson>>> = {
    format: handleFormat,
    apply_code_action: handleApplyCodeAction,
    help: async (params) => handleHelp(EDIT_HELP, params),
  };

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: readOnly ? [QUERY_TOOL_DEF] : [RENAME_TOOL_DEF, QUERY_TOOL_DEF, EDIT_TOOL_DEF],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: rawArgs } = request.params;
    try {
      if (name === "gleam_query") {
        const { action, params } = extractActionParams(rawArgs);
        const handler = queryHandlers[action];
        if (!handler) {
          throw new Error(
            `Unknown gleam_query action "${action}". Available: ${Object.keys(queryHandlers).join(", ")}.`,
          );
        }
        return await handler(params);
      }

      if (readOnly) {
        throw new Error(`Tool "${name}" is disabled in --read-only mode.`);
      }

      if (name === "gleam_rename") {
        return await handleRename(rawArgs);
      }

      if (name === "gleam_edit") {
        const { action, params } = extractActionParams(rawArgs);
        const handler = editHandlers[action];
        if (!handler) {
          throw new Error(
            `Unknown gleam_edit action "${action}". Available: ${Object.keys(editHandlers).join(", ")}.`,
          );
        }
        return await handler(params);
      }

      throw new Error(`Unknown tool "${name}".`);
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
  });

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

export { listProjectGleamFiles };
