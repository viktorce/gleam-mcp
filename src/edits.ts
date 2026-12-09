import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DocumentSnapshot, GleamLspClient } from "./lsp-client.js";
import type { LspPosition, LspTextDocumentEdit, LspTextEdit, LspWorkspaceEdit } from "./types.js";
import {
  canonicalizePath,
  isInsideDir,
  relativeToRoot,
  uriToPath,
} from "./workspace.js";

export interface ExtractedFileEdits {
  absPath: string;
  expectedVersion: number | null | undefined;
  edits: LspTextEdit[];
}

export interface AppliedFileEdit {
  file: string;
  editCount: number;
  changed?: boolean | undefined;
  preview?: Array<{
    startLine: number;
    endLine: number;
    newText: string;
  }> | undefined;
}

export interface WorkspaceEditSummary {
  dryRun: boolean;
  files: AppliedFileEdit[];
  totalEdits: number;
  changedFiles: number;
  syncWarnings: string[];
}

export type FileCommitter = (targetPath: string, content: string) => void;

export function atomicWriteFile(targetPath: string, content: string): void {
  const dir = path.dirname(targetPath);
  const base = path.basename(targetPath);
  const tmpPath = path.join(dir, `.${base}.gleam-mcp-${process.pid}-${randomBytes(6).toString("hex")}.tmp`);
  let mode: number | undefined;
  try {
    mode = fs.statSync(targetPath).mode;
  } catch {
    mode = undefined;
  }

  try {
    fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode });
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // Best-effort temp cleanup.
    }
    throw err;
  }
}

export function extractEditsByFile(
  edit: LspWorkspaceEdit,
  projectRoot: string,
): Map<string, ExtractedFileEdits> {
  const byFile = new Map<string, ExtractedFileEdits>();

  function addEdits(
    uri: string,
    edits: LspTextEdit[],
    expectedVersion?: number | null,
  ): void {
    const absPath = canonicalizePath(uriToPath(uri));
    if (!isInsideDir(absPath, projectRoot)) {
      throw new Error(`Refusing to edit file outside project root (${projectRoot}): ${absPath}`);
    }
    const rel = relativeToRoot(projectRoot, absPath);
    if (rel === "build" || rel.startsWith("build/")) {
      throw new Error(`Refusing to edit file inside build/: ${rel}`);
    }
    const existing = byFile.get(absPath);
    if (existing) {
      if (
        expectedVersion !== undefined &&
        expectedVersion !== null &&
        existing.expectedVersion !== undefined &&
        existing.expectedVersion !== null &&
        existing.expectedVersion !== expectedVersion
      ) {
        throw new Error(
          `Conflicting document versions (${existing.expectedVersion} vs ${expectedVersion}) in workspace edit for ${rel}.`,
        );
      }
      if (expectedVersion !== undefined && expectedVersion !== null) {
        existing.expectedVersion = expectedVersion;
      }
      existing.edits.push(...edits);
    } else {
      byFile.set(absPath, {
        absPath,
        expectedVersion,
        edits: [...edits],
      });
    }
  }

  if (edit.documentChanges) {
    for (const change of edit.documentChanges) {
      if (isTextDocumentEdit(change)) {
        addEdits(change.textDocument.uri, change.edits, change.textDocument.version);
      } else if ("kind" in change) {
        throw new Error(
          `Workspace edit includes unsupported file resource operation "${String(change.kind)}".`,
        );
      }
    }
  } else if (edit.changes) {
    for (const [uri, edits] of Object.entries(edit.changes)) {
      addEdits(uri, edits, undefined);
    }
  }

  return byFile;
}

function isTextDocumentEdit(
  change: LspTextDocumentEdit | { kind: string; [key: string]: unknown },
): change is LspTextDocumentEdit {
  return (
    "textDocument" in change &&
    typeof change.textDocument === "object" &&
    change.textDocument !== null &&
    "uri" in change.textDocument &&
    typeof change.textDocument.uri === "string" &&
    "edits" in change &&
    Array.isArray(change.edits)
  );
}

/**
 * Apply LSP TextEdits to a string cleanly by sorting in reverse document order.
 * Detects and rejects overlapping edits so offsets never corrupt the file.
 */
export function applyTextEdits(content: string, edits: LspTextEdit[]): string {
  if (edits.length === 0) return content;

  const lineStarts = computeLineStarts(content);
  const indexed = edits.map((edit) => {
    const startOffset = positionToOffset(content, lineStarts, edit.range.start);
    const endOffset = positionToOffset(content, lineStarts, edit.range.end);
    if (endOffset < startOffset) {
      throw new Error("Invalid LSP TextEdit: end position precedes start position.");
    }
    return { edit, startOffset, endOffset };
  });

  indexed.sort((a, b) => a.startOffset - b.startOffset || a.endOffset - b.endOffset);
  for (let i = 1; i < indexed.length; i++) {
    const prev = indexed[i - 1]!;
    const curr = indexed[i]!;
    if (curr.startOffset < prev.endOffset) {
      throw new Error("Overlapping LSP TextEdits cannot be applied safely.");
    }
  }

  let updated = content;
  for (let i = indexed.length - 1; i >= 0; i--) {
    const { edit, startOffset, endOffset } = indexed[i]!;
    updated = updated.slice(0, startOffset) + edit.newText + updated.slice(endOffset);
  }

  return updated;
}

function computeLineStarts(content: string): number[] {
  const starts = [0];
  for (let i = 0; i < content.length; i++) {
    if (content[i] === "\n") {
      starts.push(i + 1);
    }
  }
  return starts;
}

function positionToOffset(content: string, lineStarts: number[], pos: LspPosition): number {
  if (pos.line < 0) {
    return 0;
  }
  if (pos.line >= lineStarts.length) {
    return content.length;
  }
  const lineStart = lineStarts[pos.line]!;
  const nextLineStart =
    pos.line + 1 < lineStarts.length ? lineStarts[pos.line + 1]! : content.length;

  let lineEnd = nextLineStart;
  if (lineEnd > lineStart && content[lineEnd - 1] === "\n") {
    lineEnd -= 1;
    if (lineEnd > lineStart && content[lineEnd - 1] === "\r") {
      lineEnd -= 1;
    }
  }

  const clampedChar = Math.max(0, Math.min(pos.character, lineEnd - lineStart));
  return lineStart + clampedChar;
}

export async function applyWorkspaceEdit(options: {
  edit: LspWorkspaceEdit;
  projectRoot: string;
  client: GleamLspClient;
  dryRun: boolean;
  snapshots?: Map<string, DocumentSnapshot> | undefined;
  commitFile?: FileCommitter | undefined;
  includePreview?: boolean | undefined;
}): Promise<WorkspaceEditSummary> {
  const { edit, projectRoot, client, dryRun, snapshots } = options;
  const includePreview = options.includePreview ?? dryRun;
  const commitFile = options.commitFile ?? atomicWriteFile;
  const byFile = extractEditsByFile(edit, projectRoot);

  // Stage and validate every file against LSP snapshots and current disk content
  // before modifying a single byte on disk.
  const staged: Array<{
    absPath: string;
    relPath: string;
    original: string;
    updated: string;
    edits: LspTextEdit[];
  }> = [];

  for (const [absPath, entry] of byFile) {
    const relPath = relativeToRoot(projectRoot, absPath);
    const snapshot = snapshots?.get(absPath) ?? client.getDocumentSnapshot(absPath);

    if (
      entry.expectedVersion !== undefined &&
      entry.expectedVersion !== null &&
      snapshot &&
      entry.expectedVersion !== snapshot.version
    ) {
      throw new Error(
        `Stale workspace edit for ${relPath}: LSP produced edits for version ${entry.expectedVersion}, but current synced version is ${snapshot.version}. Retry the operation.`,
      );
    }

    let diskContent: string;
    try {
      diskContent = fs.readFileSync(absPath, "utf8");
    } catch (err) {
      throw new Error(
        `Cannot apply edit to ${relPath}: file no longer exists or is unreadable (${err instanceof Error ? err.message : String(err)}).`,
      );
    }

    if (snapshot && diskContent !== snapshot.content) {
      throw new Error(
        `Stale workspace edit for ${relPath}: file changed on disk since gleam lsp computed the edit. Retry the operation.`,
      );
    }

    const updated = applyTextEdits(diskContent, entry.edits);
    staged.push({
      absPath,
      relPath,
      original: diskContent,
      updated,
      edits: entry.edits,
    });
  }

  staged.sort((a, b) => a.relPath.localeCompare(b.relPath));

  const syncWarnings: string[] = [];

  if (!dryRun) {
    // Phase 1: commit all changed files to disk. Record each file BEFORE attempting
    // the write so that even a partial overwrite / truncation on the failing target
    // is included in rollback.
    const attempted: Array<{ absPath: string; relPath: string; original: string }> = [];
    try {
      for (const item of staged) {
        if (item.updated !== item.original) {
          attempted.push({
            absPath: item.absPath,
            relPath: item.relPath,
            original: item.original,
          });
          commitFile(item.absPath, item.updated);
        }
      }
    } catch (writeErr) {
      const rollbackFailures: string[] = [];
      for (let i = attempted.length - 1; i >= 0; i--) {
        const target = attempted[i]!;
        try {
          // Restore from in-memory backup if disk content was altered or truncated.
          const current = fs.existsSync(target.absPath)
            ? fs.readFileSync(target.absPath, "utf8")
            : undefined;
          if (current !== target.original) {
            fs.writeFileSync(target.absPath, target.original, "utf8");
          }
        } catch (rbErr) {
          rollbackFailures.push(
            `${target.relPath} (${rbErr instanceof Error ? rbErr.message : String(rbErr)})`,
          );
        }
      }
      const msg = writeErr instanceof Error ? writeErr.message : String(writeErr);
      if (rollbackFailures.length > 0) {
        throw new Error(
          `Workspace edit failed mid-write (${msg}) and rollback failed for: ${rollbackFailures.join(", ")}.`,
        );
      }
      throw new Error(
        `Workspace edit failed mid-write (${msg}); restored all ${attempted.length} attempted file(s) from backup.`,
      );
    }

    // Phase 2: synchronize written files with gleam lsp AFTER disk commit succeeds.
    for (const w of attempted) {
      try {
        await client.syncFile(w.absPath);
      } catch (syncErr) {
        syncWarnings.push(
          `Disk write succeeded, but LSP sync failed for ${w.relPath}: ${syncErr instanceof Error ? syncErr.message : String(syncErr)}`,
        );
      }
    }
  }

  let totalEdits = 0;
  let changedFiles = 0;
  const files: AppliedFileEdit[] = staged.map((item) => {
    totalEdits += item.edits.length;
    const changed = item.updated !== item.original;
    if (changed) changedFiles += 1;
    const entry: AppliedFileEdit = {
      file: item.relPath,
      editCount: item.edits.length,
    };
    if (!changed) {
      entry.changed = false;
    }
    if (includePreview) {
      entry.preview = item.edits.map((e) => ({
        startLine: e.range.start.line + 1,
        endLine: e.range.end.line + 1,
        newText: e.newText,
      }));
    }
    return entry;
  });

  return { dryRun, files, totalEdits, changedFiles, syncWarnings };
}
