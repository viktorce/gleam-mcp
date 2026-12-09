export interface LspPosition {
  line: number;
  character: number;
}

export interface LspRange {
  start: LspPosition;
  end: LspPosition;
}

export interface LspLocation {
  uri: string;
  range: LspRange;
}

export interface LspLocationLink {
  originSelectionRange?: LspRange;
  targetUri: string;
  targetRange: LspRange;
  targetSelectionRange: LspRange;
}

export interface LspDocumentSymbol {
  name: string;
  detail?: string;
  kind: number;
  range: LspRange;
  selectionRange: LspRange;
  children?: LspDocumentSymbol[];
}

export interface LspSymbolInformation {
  name: string;
  kind: number;
  location: LspLocation;
  containerName?: string;
}

export interface LspMarkupContent {
  kind: string;
  value: string;
}

export type LspMarkedString = string | { language: string; value: string };

export interface LspHover {
  contents: LspMarkupContent | LspMarkedString | LspMarkedString[];
  range?: LspRange;
}

export interface LspTextEdit {
  range: LspRange;
  newText: string;
}

export interface LspTextDocumentEdit {
  textDocument: {
    uri: string;
    version?: number | null;
  };
  edits: LspTextEdit[];
}

export interface LspWorkspaceEdit {
  changes?: Record<string, LspTextEdit[]>;
  documentChanges?: Array<LspTextDocumentEdit | { kind: string; [key: string]: unknown }>;
}

export interface LspCodeAction {
  title: string;
  kind?: string;
  isPreferred?: boolean;
  edit?: LspWorkspaceEdit;
  command?: {
    title: string;
    command: string;
    arguments?: unknown[];
  };
}

export interface LspDiagnostic {
  range: LspRange;
  severity?: number;
  code?: string | number;
  source?: string;
  message: string;
}

export interface LspPrepareRenameResult {
  range?: LspRange;
  placeholder?: string;
  start?: LspPosition;
  end?: LspPosition;
}

export interface LspServerCapabilities {
  codeActionProvider?: boolean | Record<string, unknown>;
  completionProvider?: Record<string, unknown>;
  definitionProvider?: boolean | Record<string, unknown>;
  diagnosticProvider?: boolean | Record<string, unknown>;
  documentFormattingProvider?: boolean | Record<string, unknown>;
  documentHighlightProvider?: boolean | Record<string, unknown>;
  documentSymbolProvider?: boolean | Record<string, unknown>;
  foldingRangeProvider?: boolean | Record<string, unknown>;
  hoverProvider?: boolean | Record<string, unknown>;
  implementationProvider?: boolean | Record<string, unknown>;
  callHierarchyProvider?: boolean | Record<string, unknown>;
  referencesProvider?: boolean | Record<string, unknown>;
  renameProvider?: boolean | { prepareProvider?: boolean };
  signatureHelpProvider?: Record<string, unknown>;
  textDocumentSync?: number | {
    openClose?: boolean;
    change?: number;
    save?: boolean | { includeText?: boolean };
  };
  typeDefinitionProvider?: boolean | Record<string, unknown>;
  workspaceSymbolProvider?: boolean | Record<string, unknown>;
  workspace?: Record<string, unknown>;
  [key: string]: unknown;
}

export type SymbolVisibility = "pub" | "private" | "unknown";

export interface NormalizedSymbol {
  name: string;
  namePath: string;
  kind: string;
  lspKind: number;
  visibility: SymbolVisibility;
  signature: string | undefined;
  file: string;
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
  selectionLine: number;
  selectionColumn: number;
  children: NormalizedSymbol[];
}

export interface ReferenceEntry {
  file: string;
  line: number;
  column: number;
  enclosingSymbol?: string | undefined;
  isImport?: true | undefined;
  isDeclaration?: true | undefined;
  lineText: string;
}

export interface DiagnosticEntry {
  severity: "error" | "warning" | "info" | "hint";
  title: string;
  file?: string | undefined;
  line?: number | undefined;
  column?: number | undefined;
  target?: "erlang" | "javascript" | undefined;
  message: string;
  source: "gleam-lsp" | "gleam-check";
}

export interface PackageInfo {
  name: string;
  version: string | undefined;
  source: "installed" | "declared-only";
  isDev: boolean;
  path: string | undefined;
  modules: string[];
}

export interface PackageSymbol {
  packageName: string;
  moduleName: string;
  file: string;
  name: string;
  kind: "function" | "type" | "opaque_type" | "type_alias" | "constant";
  line: number;
  signature: string;
  docs: string | undefined;
}
