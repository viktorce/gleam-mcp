import type {
  LspDocumentSymbol,
  LspHover,
  LspLocation,
  LspLocationLink,
  LspPosition,
  LspRange,
  NormalizedSymbol,
  SymbolVisibility,
} from "./types.js";

export const LSP_KIND_MAP: Record<number, string> = {
  1: "File",
  2: "Module",
  3: "Namespace",
  4: "Package",
  5: "Type",
  6: "Method",
  7: "Property",
  8: "Field",
  9: "Constructor",
  10: "Enum",
  11: "Interface",
  12: "Function",
  13: "Variable",
  14: "Constant",
  15: "String",
  16: "Number",
  17: "Boolean",
  18: "Array",
  19: "Object",
  20: "Key",
  21: "Null",
  22: "Variant",
  23: "Event",
  24: "Operator",
  25: "TypeParameter",
};

export function splitLines(content: string): string[] {
  return content.split(/\r?\n/);
}

export function mapLspKind(
  lspKind: number,
  lines: string[],
  startLine0: number,
  endLine0: number,
  parentKind?: string,
): string {
  let kind = LSP_KIND_MAP[lspKind] ?? `Kind(${lspKind})`;
  if (lspKind === 5 && isTypeAliasDeclaration(lines, startLine0, endLine0)) {
    kind = "TypeAlias";
  } else if (parentKind === "Type" && (lspKind === 9 || lspKind === 22)) {
    // Unify Gleam's Constructor (9, variant with fields) and Struct (22, zero-arg variant).
    kind = "Variant";
  }
  return kind;
}

function isTypeAliasDeclaration(lines: string[], startLine0: number, endLine0: number): boolean {
  const maxLine = Math.min(lines.length - 1, Math.max(startLine0, endLine0), startLine0 + 12);
  let sawTypeHeader = false;
  let parenDepth = 0;

  for (let i = startLine0; i <= maxLine; i++) {
    const code = maskCommentsAndStrings(lines[i] ?? "");
    if (!sawTypeHeader) {
      if (!/^\s*(?:pub\s+)?type\s+[A-Z]\w*/.test(code)) {
        return false;
      }
      sawTypeHeader = true;
    }

    for (let c = 0; c < code.length; c++) {
      const ch = code[c];
      if (ch === "(") parenDepth += 1;
      else if (ch === ")" && parenDepth > 0) parenDepth -= 1;
      else if (parenDepth === 0 && ch === "{") return false;
      else if (parenDepth === 0 && ch === "=") return true;
    }
  }
  return false;
}

export function detectDeclarationVisibility(lineText: string): SymbolVisibility {
  const trimmed = lineText.trimStart();
  if (trimmed.startsWith("pub ")) {
    return "pub";
  }
  if (/^(?:fn|type|const|opaque\s+type)\s/.test(trimmed)) {
    return "private";
  }
  return "unknown";
}

function isOpaqueTypeLine(lineText: string): boolean {
  return /^\s*(?:pub\s+)?opaque\s+type\s+/.test(lineText);
}

export function normalizeDocumentSymbols(
  symbols: Array<LspDocumentSymbol | { name: string; kind: number; location?: LspLocation; detail?: string }>,
  content: string,
  relativeFile: string,
): NormalizedSymbol[] {
  const lines = splitLines(content);

  function convert(
    sym: LspDocumentSymbol | { name: string; kind: number; location?: LspLocation; detail?: string },
    parentPath: string | undefined,
    parentKind: string | undefined,
    parentMemberVisibility: SymbolVisibility | undefined,
  ): NormalizedSymbol {
    const range: LspRange =
      "range" in sym && sym.range
        ? sym.range
        : "location" in sym && sym.location
          ? sym.location.range
          : { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } };
    const selectionRange: LspRange =
      "selectionRange" in sym && sym.selectionRange ? sym.selectionRange : range;

    const selLine = selectionRange.start.line;
    const selLineText = lines[selLine] ?? "";
    const kind = mapLspKind(sym.kind, lines, selLine, range.end.line, parentKind);

    let visibility: SymbolVisibility;
    let memberVisibilityForChildren: SymbolVisibility | undefined;

    if (parentKind === "Type" || parentKind === "Variant") {
      visibility = parentMemberVisibility ?? "unknown";
      memberVisibilityForChildren = visibility;
    } else {
      visibility = detectDeclarationVisibility(selLineText);
      if (kind === "Type") {
        // Public non-opaque custom types expose their variants/fields publicly;
        // pub opaque types and private types keep their constructors/fields private.
        memberVisibilityForChildren =
          visibility === "pub" && !isOpaqueTypeLine(selLineText) ? "pub" : "private";
      }
    }

    const namePath = parentPath ? `${parentPath}/${sym.name}` : sym.name;
    const rawChildren = "children" in sym && Array.isArray(sym.children) ? sym.children : [];
    const children = rawChildren
      .map((child) => convert(child, namePath, kind, memberVisibilityForChildren))
      .sort(compareSymbols);

    return {
      name: sym.name,
      namePath,
      kind,
      lspKind: sym.kind,
      visibility,
      signature: sym.detail,
      file: relativeFile,
      startLine: range.start.line + 1,
      startColumn: range.start.character + 1,
      endLine: range.end.line + 1,
      endColumn: range.end.character + 1,
      selectionLine: selectionRange.start.line + 1,
      selectionColumn: selectionRange.start.character + 1,
      children,
    };
  }

  return symbols
    .map((sym) => convert(sym, undefined, undefined, undefined))
    .sort(compareSymbols);
}

function compareSymbols(a: NormalizedSymbol, b: NormalizedSymbol): number {
  if (a.startLine !== b.startLine) return a.startLine - b.startLine;
  if (a.startColumn !== b.startColumn) return a.startColumn - b.startColumn;
  return a.name.localeCompare(b.name);
}

export function flattenSymbols(symbols: NormalizedSymbol[]): NormalizedSymbol[] {
  const result: NormalizedSymbol[] = [];
  function visit(list: NormalizedSymbol[]): void {
    for (const s of list) {
      result.push(s);
      if (s.children.length > 0) {
        visit(s.children);
      }
    }
  }
  visit(symbols);
  return result;
}

export interface PositionCandidate {
  line: number;
  column: number;
  label: string;
  lineText: string;
}

export interface PositionResolution {
  position: LspPosition;
  line: number;
  column: number;
  matchedBy: string;
}

export class AmbiguousSymbolError extends Error {
  readonly candidates: PositionCandidate[];

  constructor(symbol: string, candidates: PositionCandidate[]) {
    const summary = candidates
      .slice(0, 10)
      .map((c) => `  line ${c.line}, col ${c.column} (${c.label}): ${c.lineText.trim()}`)
      .join("\n");
    super(
      `Symbol "${symbol}" matches ${candidates.length} locations. Provide \`line\` (and optionally \`column\`) or a more specific \`symbol\` path:\n${summary}`,
    );
    this.name = "AmbiguousSymbolError";
    this.candidates = candidates;
  }
}

export function resolvePosition(options: {
  content: string;
  symbols: NormalizedSymbol[];
  symbol?: string | undefined;
  line?: number | undefined;
  column?: number | undefined;
}): PositionResolution {
  const lines = splitLines(options.content);
  const { line, column } = options;
  let symbol = options.symbol;

  if (symbol !== undefined) {
    symbol = symbol.trim();
    if (symbol.length === 0) {
      throw new Error("`symbol` must be a non-empty identifier or symbol path.");
    }
  }

  // Case 1: explicit 1-based line and column.
  if (line !== undefined && column !== undefined) {
    validateLineBounds(line, lines.length);
    const lineText = lines[line - 1] ?? "";
    if (column < 1 || column > lineText.length + 1) {
      throw new Error(
        `Column ${column} is out of bounds for line ${line} (length ${lineText.length}).`,
      );
    }
    return {
      position: { line: line - 1, character: column - 1 },
      line,
      column,
      matchedBy: "line+column",
    };
  }

  // Case 2: symbol + explicit 1-based line (finds exact column on that line).
  if (symbol !== undefined && line !== undefined) {
    validateLineBounds(line, lines.length);
    const maskedLines = maskDocumentCommentsAndStrings(options.content);
    const lineText = lines[line - 1] ?? "";
    const maskedLine = maskedLines[line - 1] ?? "";
    const cols = findIdentifierColumnsInMaskedLine(maskedLine, symbol);
    if (cols.length === 0) {
      throw new Error(
        `Could not find "${symbol}" on line ${line}: ${lineText.trim()}`,
      );
    }
    if (cols.length > 1) {
      throw new AmbiguousSymbolError(
        symbol,
        cols.map((c) => ({
          line,
          column: c + 1,
          label: "line occurrence",
          lineText,
        })),
      );
    }
    const charIndex = cols[0]!;
    return {
      position: { line: line - 1, character: charIndex },
      line,
      column: charIndex + 1,
      matchedBy: "symbol+line",
    };
  }

  // Case 3: symbol only (check document symbols first, then identifier occurrences in file).
  if (symbol !== undefined) {
    const flat = flattenSymbols(options.symbols);

    // Exact namePath match (e.g., "Role/Admin" or "User/User/name").
    const byNamePath = flat.filter((s) => s.namePath === symbol);
    if (byNamePath.length === 1) {
      const target = byNamePath[0]!;
      return {
        position: { line: target.selectionLine - 1, character: target.selectionColumn - 1 },
        line: target.selectionLine,
        column: target.selectionColumn,
        matchedBy: "documentSymbol:namePath",
      };
    }

    // Support `Type/field` shorthand for record fields (e.g., "Element/children" -> "Element/Element/children").
    if (symbol.includes("/")) {
      const parts = symbol.split("/");
      if (parts.length === 2) {
        const [typeName, fieldName] = parts;
        const typeFields = flat.filter(
          (s) =>
            s.kind === "Field" &&
            s.name === fieldName &&
            s.namePath.split("/")[0] === typeName,
        );
        if (typeFields.length > 0) {
          const target = typeFields[0]!;
          return {
            position: { line: target.selectionLine - 1, character: target.selectionColumn - 1 },
            line: target.selectionLine,
            column: target.selectionColumn,
            matchedBy: "documentSymbol:typeField",
          };
        }
      }
    }

    // Exact symbol name match among declarations in file.
    const byName = flat.filter((s) => s.name === symbol);
    if (byName.length === 1) {
      const target = byName[0]!;
      return {
        position: { line: target.selectionLine - 1, character: target.selectionColumn - 1 },
        line: target.selectionLine,
        column: target.selectionColumn,
        matchedBy: "documentSymbol:name",
      };
    }
    if (byName.length > 1) {
      // In Gleam, fields with the same name across multiple variants of one custom type
      // are a single shared type-level field, so targeting any variant's field is unambiguous.
      const allSameTypeField =
        byName.every((s) => s.kind === "Field") &&
        new Set(byName.map((s) => s.namePath.split("/")[0])).size === 1;
      if (allSameTypeField) {
        const target = byName[0]!;
        return {
          position: { line: target.selectionLine - 1, character: target.selectionColumn - 1 },
          line: target.selectionLine,
          column: target.selectionColumn,
          matchedBy: "documentSymbol:sharedField",
        };
      }
      throw new AmbiguousSymbolError(
        symbol,
        byName.map((s) => ({
          line: s.selectionLine,
          column: s.selectionColumn,
          label: `${s.kind} ${s.namePath}`,
          lineText: lines[s.selectionLine - 1] ?? "",
        })),
      );
    }

    // Fall back to searching occurrences across the document with multiline strings & comments masked.
    const maskedLines = maskDocumentCommentsAndStrings(options.content);
    const hits: PositionCandidate[] = [];
    for (let i = 0; i < lines.length; i++) {
      const text = lines[i] ?? "";
      const masked = maskedLines[i] ?? "";
      for (const col of findIdentifierColumnsInMaskedLine(masked, symbol)) {
        hits.push({
          line: i + 1,
          column: col + 1,
          label: "source occurrence",
          lineText: text,
        });
      }
    }
    if (hits.length === 1) {
      const hit = hits[0]!;
      return {
        position: { line: hit.line - 1, character: hit.column - 1 },
        line: hit.line,
        column: hit.column,
        matchedBy: "source:unique",
      };
    }
    if (hits.length > 1) {
      throw new AmbiguousSymbolError(symbol, hits);
    }

    throw new Error(`Could not find symbol "${symbol}" in file.`);
  }

  // Case 4: line only without symbol or column -> pick the first symbol whose selection is on that line.
  if (line !== undefined) {
    validateLineBounds(line, lines.length);
    const flat = flattenSymbols(options.symbols);
    const onLine = flat.filter((s) => s.selectionLine === line);
    if (onLine.length === 1) {
      const target = onLine[0]!;
      return {
        position: { line: target.selectionLine - 1, character: target.selectionColumn - 1 },
        line: target.selectionLine,
        column: target.selectionColumn,
        matchedBy: "line:documentSymbol",
      };
    }
    const lineText = lines[line - 1] ?? "";
    const firstNonSpace = lineText.search(/\S/);
    const col = firstNonSpace === -1 ? 0 : firstNonSpace;
    return {
      position: { line: line - 1, character: col },
      line,
      column: col + 1,
      matchedBy: "line:firstToken",
    };
  }

  throw new Error("Provide either `symbol`, `line` and `column`, or both `symbol` and `line`.");
}

export function validateRangeEnd(
  content: string,
  startLine1: number,
  startCol1: number,
  endLine1?: number,
  endCol1?: number,
): LspPosition {
  const lines = splitLines(content);
  const resolvedEndLine = endLine1 ?? startLine1;
  validateLineBounds(resolvedEndLine, lines.length);
  const endLineText = lines[resolvedEndLine - 1] ?? "";

  let resolvedEndCol: number;
  if (endCol1 !== undefined) {
    if (endCol1 < 1 || endCol1 > endLineText.length + 1) {
      throw new Error(
        `end_column ${endCol1} is out of bounds for line ${resolvedEndLine} (length ${endLineText.length}).`,
      );
    }
    resolvedEndCol = endCol1;
  } else if (endLine1 !== undefined && endLine1 !== startLine1) {
    // When end_line spans past start_line without end_column, select through end of end_line.
    resolvedEndCol = endLineText.length + 1;
  } else {
    resolvedEndCol = startCol1;
  }

  if (
    resolvedEndLine < startLine1 ||
    (resolvedEndLine === startLine1 && resolvedEndCol < startCol1)
  ) {
    throw new Error(
      `End position (${resolvedEndLine}:${resolvedEndCol}) precedes start position (${startLine1}:${startCol1}).`,
    );
  }

  return { line: resolvedEndLine - 1, character: resolvedEndCol - 1 };
}

function validateLineBounds(line: number, totalLines: number): void {
  if (!Number.isInteger(line) || line < 1 || line > Math.max(totalLines, 1)) {
    throw new Error(`Line ${line} is out of bounds (file has ${totalLines} lines).`);
  }
}

/**
 * Mask string literal contents (preserving multiline Gleam string state across
 * line breaks) and `//` line comments with spaces while keeping exact line count
 * and UTF-16 code unit column indices.
 */
export function maskDocumentCommentsAndStrings(content: string): string[] {
  const lines = splitLines(content);
  const masked: string[] = [];
  let inString = false;

  for (const line of lines) {
    let out = "";
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]!;
      if (inString) {
        if (ch === "\\" && i + 1 < line.length) {
          out += "  ";
          i += 1;
          continue;
        }
        if (ch === '"') {
          inString = false;
          out += '"';
          continue;
        }
        out += " ";
        continue;
      }

      if (ch === '"') {
        inString = true;
        out += '"';
        continue;
      }

      if (ch === "/" && line[i + 1] === "/") {
        out += " ".repeat(line.length - i);
        break;
      }

      out += ch;
    }
    masked.push(out);
  }

  return masked;
}

/**
 * Mask string literal contents and `//` line comments on a single line with
 * spaces while preserving exact UTF-16 code unit column indices.
 */
export function maskCommentsAndStrings(line: string): string {
  return maskDocumentCommentsAndStrings(line)[0] ?? "";
}

function findIdentifierColumnsInMaskedLine(maskedCode: string, symbol: string): number[] {
  const trimmed = symbol.trim();
  if (trimmed.length === 0) {
    throw new Error("`symbol` must be a non-empty identifier or symbol path.");
  }

  const escaped = escapeRegExp(trimmed);
  const pattern = new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`, "g");
  const dotIdx = trimmed.lastIndexOf(".");
  const memberOffset = dotIdx === -1 ? 0 : dotIdx + 1;

  const matches: number[] = [];
  let m: RegExpExecArray | null;
  while ((m = pattern.exec(maskedCode)) !== null) {
    if (m[0].length === 0) {
      pattern.lastIndex += 1;
      continue;
    }
    matches.push(m.index + memberOffset);
  }
  return matches;
}

/**
 * Find 0-based UTF-16 column indices where `symbol` appears on `lineText`.
 * Ignores string literals and comments, never loops on zero-length matches, and
 * for qualified names like `user.guest` or `u.name`, points directly at the
 * final member identifier (`guest` / `name`).
 */
export function findIdentifierColumnsOnLine(lineText: string, symbol: string): number[] {
  const trimmed = symbol.trim();
  if (trimmed.length === 0) {
    throw new Error("`symbol` must be a non-empty identifier or symbol path.");
  }
  return findIdentifierColumnsInMaskedLine(maskCommentsAndStrings(lineText), trimmed);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function findEnclosingSymbol(
  symbols: NormalizedSymbol[],
  line1Based: number,
  col1Based: number,
): NormalizedSymbol | undefined {
  let best: NormalizedSymbol | undefined;

  function visit(list: NormalizedSymbol[]): void {
    for (const s of list) {
      const afterStart =
        line1Based > s.startLine || (line1Based === s.startLine && col1Based >= s.startColumn);
      const beforeEnd =
        line1Based < s.endLine || (line1Based === s.endLine && col1Based <= s.endColumn);
      if (afterStart && beforeEnd) {
        best = s;
        if (s.children.length > 0) {
          visit(s.children);
        }
      }
    }
  }

  visit(symbols);
  return best;
}

export function isImportLine(lineText: string): boolean {
  return /^\s*import\s+/.test(lineText);
}

/**
 * Detect whether a 0-based line belongs to either a single-line import or a
 * formatted multi-line `import foo/bar.{ ... }` block.
 */
export function isLineInImport(lines: string[], lineIndex0: number): boolean {
  const line = lines[lineIndex0] ?? "";
  if (isImportLine(line)) {
    return true;
  }

  // Walk upward to see if an unclosed `import ... {` opened above this line.
  let inBlock = false;
  let braceDepth = 0;
  for (let i = 0; i <= Math.min(lineIndex0, lines.length - 1); i++) {
    const code = maskCommentsAndStrings(lines[i] ?? "");
    if (!inBlock && /^\s*import\s+/.test(code)) {
      if (code.includes("{")) {
        inBlock = true;
        braceDepth = 0;
      } else {
        continue;
      }
    }

    if (inBlock) {
      for (const ch of code) {
        if (ch === "{") braceDepth += 1;
        else if (ch === "}") braceDepth -= 1;
      }
      if (i === lineIndex0) {
        return true;
      }
      if (braceDepth <= 0) {
        inBlock = false;
      }
    }
  }

  return false;
}

export function rangesOverlap(a: LspRange, b: LspRange): boolean {
  if (a.end.line < b.start.line || b.end.line < a.start.line) {
    return false;
  }
  if (a.end.line === b.start.line && a.end.character < b.start.character) {
    return false;
  }
  if (b.end.line === a.start.line && b.end.character < a.start.character) {
    return false;
  }
  return true;
}

export function extractLocationParts(loc: LspLocation | LspLocationLink): {
  uri: string;
  range: LspRange;
} {
  if ("targetUri" in loc) {
    return {
      uri: loc.targetUri,
      range: loc.targetSelectionRange ?? loc.targetRange,
    };
  }
  return {
    uri: loc.uri,
    range: loc.range,
  };
}

export function formatHover(hover: LspHover): { type: string | undefined; docs: string | undefined; raw: string } {
  let raw = "";
  const { contents } = hover;
  if (typeof contents === "string") {
    raw = contents;
  } else if (Array.isArray(contents)) {
    raw = contents
      .map((item) => (typeof item === "string" ? item : `\`\`\`${item.language}\n${item.value}\n\`\`\``))
      .join("\n\n");
  } else if (contents && typeof contents === "object" && "value" in contents) {
    raw = contents.value;
  }

  const trimmed = raw.trim();
  const codeBlockMatch = trimmed.match(/^```gleam\r?\n([\s\S]*?)\r?\n```\s*([\s\S]*)$/);
  if (codeBlockMatch) {
    const typeText = codeBlockMatch[1]?.trim() || undefined;
    const docText = codeBlockMatch[2]?.trim() || undefined;
    return { type: typeText, docs: docText, raw: trimmed };
  }

  return { type: undefined, docs: trimmed || undefined, raw: trimmed };
}

export function extractDefinitionSnippet(
  content: string,
  targetLine1Based: number,
  symbols: NormalizedSymbol[],
  maxLines = 40,
): { startLine: number; endLine: number; snippet: string } {
  const lines = splitLines(content);
  const flat = flattenSymbols(symbols);

  // Pick the innermost symbol (smallest span) whose selection sits on targetLine1Based,
  // or else the innermost enclosing symbol containing targetLine1Based.
  const spanSize = (s: NormalizedSymbol): number => s.endLine - s.startLine;

  const bySelection = flat
    .filter((s) => s.selectionLine === targetLine1Based)
    .sort((a, b) => spanSize(a) - spanSize(b));
  const byEnclosing = flat
    .filter((s) => targetLine1Based >= s.startLine && targetLine1Based <= s.endLine)
    .sort((a, b) => spanSize(a) - spanSize(b));

  const matched = bySelection[0] ?? byEnclosing[0];

  let startLine: number;
  let endLine: number;
  if (matched) {
    if (targetLine1Based <= matched.startLine + maxLines - 1) {
      startLine = matched.startLine;
      endLine = Math.min(matched.endLine, startLine + maxLines - 1);
    } else {
      // Target is deep inside a long function: anchor the window so targetLine1Based is visible.
      const before = Math.floor(maxLines / 3);
      startLine = Math.max(matched.startLine, targetLine1Based - before);
      endLine = Math.min(matched.endLine, startLine + maxLines - 1);
    }
  } else {
    startLine = Math.max(1, targetLine1Based - 2);
    endLine = Math.min(lines.length, targetLine1Based + Math.min(12, maxLines - 3));
  }

  const snippet = lines
    .slice(startLine - 1, endLine)
    .map((text, idx) => `${startLine + idx}: ${text}`)
    .join("\n");

  return { startLine, endLine, snippet };
}
