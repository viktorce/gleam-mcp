import { execFile } from "node:child_process";
import path from "node:path";
import type { GleamLspClient } from "./lsp-client.js";
import { checkOfflineDependencyReadiness } from "./packages.js";
import type { DiagnosticEntry, LspDiagnostic } from "./types.js";
import { canonicalizePath, relativeToRoot } from "./workspace.js";

const ANSI_REGEX = /\u001B\[[0-?]*[ -/]*[@-~]/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_REGEX, "");
}

export function parseGleamCheckOutput(rawOutput: string, projectRoot: string): DiagnosticEntry[] {
  const clean = stripAnsi(rawOutput).replace(/\r\n/g, "\n");
  const lines = clean.split("\n");
  const entries: DiagnosticEntry[] = [];

  let currentSeverity: "error" | "warning" | null = null;
  let currentTitle = "";
  let currentLines: string[] = [];

  function flush(): void {
    if (!currentSeverity) return;
    const messageLines = trimTrailingProgressAndBlanks(currentLines);
    let file: string | undefined;
    let lineNum: number | undefined;
    let colNum: number | undefined;

    for (const l of messageLines) {
      const locMatch = l.match(/^\s*┌─\s+(.+):(\d+):(\d+)\s*$/);
      if (locMatch) {
        const rawPath = locMatch[1]!.trim();
        const resolved = path.isAbsolute(rawPath) ? rawPath : path.resolve(projectRoot, rawPath);
        file = relativeToRoot(projectRoot, resolved);
        lineNum = Number.parseInt(locMatch[2]!, 10);
        colNum = Number.parseInt(locMatch[3]!, 10);
        break;
      }
    }

    entries.push({
      severity: currentSeverity,
      title: currentTitle,
      file,
      line: lineNum,
      column: colNum,
      message: messageLines.join("\n").trim(),
      source: "gleam-check",
    });

    currentSeverity = null;
    currentTitle = "";
    currentLines = [];
  }

  for (const line of lines) {
    const headerMatch = line.match(/^(error|warning):\s+(.+)$/);
    if (headerMatch) {
      flush();
      currentSeverity = headerMatch[1] as "error" | "warning";
      currentTitle = headerMatch[2]!.trim();
      currentLines = [line];
      continue;
    }

    if (currentSeverity) {
      // Gleam CLI progress status lines are right-aligned with 2+ leading spaces
      // (e.g. "   Compiled in 0.17s", "   Checking app", "  Compiling app").
      if (/^ {2,}(?:Compiled in \d|Checking \S+|Compiling \S+|Downloading \S+|Downloaded \S+)/.test(line)) {
        flush();
        continue;
      }
      currentLines.push(line);
    }
  }

  flush();
  return entries;
}

function trimTrailingProgressAndBlanks(lines: string[]): string[] {
  let end = lines.length;
  while (end > 0) {
    const l = lines[end - 1] ?? "";
    if (
      l.trim() === "" ||
      /^ {2,}(?:Compiled in \d|Checking \S+|Compiling \S+)/.test(l)
    ) {
      end -= 1;
    } else {
      break;
    }
  }
  return lines.slice(0, end);
}

function mapLspDiagnostics(
  diagnostics: LspDiagnostic[],
  filePath: string,
  projectRoot: string,
): DiagnosticEntry[] {
  const rel = relativeToRoot(projectRoot, filePath);
  return diagnostics.map((d) => {
    const severity =
      d.severity === 1
        ? "error"
        : d.severity === 2
          ? "warning"
          : d.severity === 3
            ? "info"
            : "hint";
    const firstLine = d.message.split(/\r?\n/)[0]?.trim() || "Diagnostic";
    return {
      severity,
      title: firstLine,
      file: rel,
      line: d.range.start.line + 1,
      column: d.range.start.character + 1,
      message: d.message.trim(),
      source: "gleam-lsp",
    };
  });
}

export interface DiagnosticsResult {
  mode: "lsp-pull" | "gleam-check";
  ok: boolean;
  projectOk: boolean;
  otherFilesErrorCount: number;
  otherFilesWarningCount: number;
  diagnostics: DiagnosticEntry[];
  durationMs: number;
}

export type DiagnosticsTarget = "erlang" | "javascript" | "all";

export async function runDiagnostics(options: {
  client: GleamLspClient;
  gleamBin: string;
  projectRoot: string;
  filePath?: string | undefined;
  target?: DiagnosticsTarget | undefined;
  allowNetwork?: boolean | undefined;
}): Promise<DiagnosticsResult> {
  const t0 = performance.now();
  const { client, gleamBin, projectRoot, filePath, target, allowNetwork } = options;

  // Fail-closed offline dependency preflight runs BEFORE starting gleam lsp or
  // invoking gleam check so incomplete dependencies never trigger surprise network calls.
  if (!allowNetwork) {
    const check = checkOfflineDependencyReadiness(projectRoot);
    if (!check.ready) {
      throw new Error(
        `Offline dependency check failed: ${check.reasons.join("; ")}. Run \`gleam deps download\` explicitly or pass allow_network: true.`,
      );
    }
  }

  // Use native LSP pull diagnostics when a future gleam release advertises it,
  // unless an explicit compilation target was requested.
  if (filePath && !target) {
    await client.ensureStarted();
    if (client.hasCapability("diagnosticProvider")) {
      const pulled = await client.pullDiagnostics(filePath);
      if (pulled !== null) {
        const mapped = mapLspDiagnostics(pulled, filePath, projectRoot);
        const fileOk = mapped.every((d) => d.severity !== "error");
        return {
          mode: "lsp-pull",
          ok: fileOk,
          projectOk: fileOk,
          otherFilesErrorCount: 0,
          otherFilesWarningCount: 0,
          diagnostics: mapped,
          durationMs: Math.round(performance.now() - t0),
        };
      }
    }
  }

  const targetsToRun: Array<"erlang" | "javascript" | undefined> =
    target === "all" ? ["erlang", "javascript"] : [target];

  const allDiagnostics: DiagnosticEntry[] = [];
  const seenKeys = new Set<string>();
  let allTargetsClean = true;

  for (const singleTarget of targetsToRun) {
    const args = singleTarget ? ["check", "--target", singleTarget] : ["check"];
    const { exitCode, combined } = await execGleamCheck(gleamBin, args, projectRoot);
    const parsed = parseGleamCheckOutput(combined, projectRoot);

    if (exitCode !== 0 && parsed.length === 0) {
      const cleaned = stripAnsi(combined).trim();
      parsed.push({
        severity: "error",
        title: `gleam check exited with code ${exitCode}`,
        file: undefined,
        line: undefined,
        column: undefined,
        message: cleaned || `gleam check failed with exit code ${exitCode}`,
        source: "gleam-check",
      });
    }

    if (exitCode !== 0 || parsed.some((d) => d.severity === "error")) {
      allTargetsClean = false;
    }

    for (const d of parsed) {
      const key = `${d.severity}\0${d.title}\0${d.file ?? ""}\0${d.line ?? ""}\0${d.column ?? ""}\0${d.message}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      if (target === "all" && singleTarget) {
        allDiagnostics.push({ ...d, target: singleTarget });
      } else {
        allDiagnostics.push(d);
      }
    }
  }

  const projectOk = allTargetsClean && allDiagnostics.every((d) => d.severity !== "error");

  if (filePath) {
    const targetRel = relativeToRoot(projectRoot, canonicalizePath(filePath));
    const scoped: DiagnosticEntry[] = [];
    let otherFilesErrorCount = 0;
    let otherFilesWarningCount = 0;

    for (const d of allDiagnostics) {
      if (d.file === undefined || d.file === targetRel) {
        scoped.push(d);
      } else if (d.severity === "error") {
        otherFilesErrorCount += 1;
      } else if (d.severity === "warning") {
        otherFilesWarningCount += 1;
      }
    }

    return {
      mode: "gleam-check",
      ok: scoped.every((d) => d.severity !== "error"),
      projectOk,
      otherFilesErrorCount,
      otherFilesWarningCount,
      diagnostics: scoped,
      durationMs: Math.round(performance.now() - t0),
    };
  }

  return {
    mode: "gleam-check",
    ok: projectOk,
    projectOk,
    otherFilesErrorCount: 0,
    otherFilesWarningCount: 0,
    diagnostics: allDiagnostics,
    durationMs: Math.round(performance.now() - t0),
  };
}

function execGleamCheck(
  gleamBin: string,
  args: string[],
  cwd: string,
): Promise<{ exitCode: number; combined: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      gleamBin,
      args,
      {
        cwd,
        encoding: "utf8",
        timeout: 30_000,
        maxBuffer: 10 * 1024 * 1024,
        env: {
          ...process.env,
          NO_COLOR: "1",
        },
      },
      (err, stdout, stderr) => {
        const combined = [stderr, stdout].filter(Boolean).join("\n");
        if (!err) {
          resolve({ exitCode: 0, combined });
          return;
        }
        const code = typeof err.code === "number" ? err.code : 1;
        if ("killed" in err && err.killed) {
          reject(new Error(`gleam check timed out in ${cwd}`));
          return;
        }
        resolve({ exitCode: code, combined });
      },
    );
  });
}
