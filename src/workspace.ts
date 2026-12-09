import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const IGNORED_DIRS = new Set([
  "build",
  ".git",
  "node_modules",
  "_build",
  ".gleam",
]);

function isExecutableFile(candidate: string): boolean {
  try {
    fs.accessSync(candidate, fs.constants.X_OK);
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

export function resolveGleamBinary(explicitPath?: string): string {
  if (explicitPath !== undefined) {
    const trimmed = explicitPath.trim();
    if (!trimmed || !isExecutableFile(trimmed)) {
      throw new Error(`Explicit --gleam-bin path is not an executable file: ${explicitPath}`);
    }
    return trimmed;
  }

  const envBin = process.env["GLEAM_BIN"];
  if (envBin !== undefined && envBin.trim().length > 0) {
    const trimmed = envBin.trim();
    if (!isExecutableFile(trimmed)) {
      throw new Error(`GLEAM_BIN environment variable is not an executable file: ${envBin}`);
    }
    return trimmed;
  }

  const candidates = [
    ...findOnPath("gleam"),
    "/opt/homebrew/bin/gleam",
    "/usr/local/bin/gleam",
    "/usr/bin/gleam",
  ];

  for (const candidate of candidates) {
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }

  throw new Error(
    "Could not find executable `gleam` binary. Pass --gleam-bin, set GLEAM_BIN, or add gleam to PATH.",
  );
}

function findOnPath(name: string): string[] {
  const pathEnv = process.env["PATH"];
  if (!pathEnv) {
    return [];
  }
  const exts = process.platform === "win32" ? [".exe", ".cmd", ""] : [""];
  const results: string[] = [];
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      results.push(path.join(dir, name + ext));
    }
  }
  return results;
}

export function getGleamVersion(gleamBin: string): string {
  const out = execFileSync(gleamBin, ["--version"], {
    encoding: "utf8",
    timeout: 5000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return out.trim();
}

/**
 * Canonicalize a path even when the leaf (or tail segments) do not yet exist.
 * Walks up to the deepest existing ancestor, resolves symlinks via realpathSync,
 * and re-attaches the remaining path segments so symlink escapes and OS aliases
 * like /tmp -> /private/tmp are always handled consistently.
 */
export function canonicalizePath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    // Walk up until we find an existing ancestor.
    const tail: string[] = [];
    let current = resolved;
    while (true) {
      const parent = path.dirname(current);
      if (parent === current) {
        return resolved;
      }
      tail.unshift(path.basename(current));
      current = parent;
      try {
        const realAncestor = fs.realpathSync(current);
        return path.join(realAncestor, ...tail);
      } catch {
        // Keep walking up.
      }
    }
  }
}

export function findGleamRoot(startPath: string, fallbackRoot?: string): string {
  const resolved = canonicalizePath(startPath);
  let current = resolved;
  try {
    if (fs.statSync(resolved).isFile()) {
      current = path.dirname(resolved);
    }
  } catch {
    current = path.dirname(resolved);
  }

  while (true) {
    const manifest = path.join(current, "gleam.toml");
    if (fs.existsSync(manifest) && fs.statSync(manifest).isFile()) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }

  if (fallbackRoot) {
    const fallback = canonicalizePath(fallbackRoot);
    if (fs.existsSync(path.join(fallback, "gleam.toml"))) {
      return fallback;
    }
  }

  throw new Error(
    `Could not find gleam.toml in ${startPath} or any parent directory. Pass project_root or a file inside a Gleam project.`,
  );
}

export function isInsideDir(candidatePath: string, rootDir: string): boolean {
  const canonRoot = canonicalizePath(rootDir);
  const canonCandidate = canonicalizePath(candidatePath);
  const rel = path.relative(canonRoot, canonCandidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export interface ResolveProjectFileOptions {
  allowBuildPackages?: boolean;
  mustExist?: boolean;
  requireGleamExt?: boolean;
}

export function resolveProjectFile(
  filePath: string,
  projectRoot?: string,
  options: ResolveProjectFileOptions = {},
): { root: string; absolutePath: string; relativePath: string } {
  const allowBuildPackages = options.allowBuildPackages ?? false;
  const mustExist = options.mustExist ?? true;
  const requireGleamExt = options.requireGleamExt ?? true;

  let candidate: string;
  if (path.isAbsolute(filePath)) {
    candidate = canonicalizePath(filePath);
  } else {
    const base = projectRoot ? canonicalizePath(projectRoot) : canonicalizePath(process.cwd());
    candidate = canonicalizePath(path.resolve(base, filePath));
  }

  const root = projectRoot ? findGleamRoot(projectRoot) : findGleamRoot(candidate);

  if (!isInsideDir(candidate, root)) {
    throw new Error(`Path escapes Gleam project root (${root}): ${filePath}`);
  }

  const relativePath = toPosixPath(path.relative(root, candidate));
  if (!allowBuildPackages && (relativePath === "build" || relativePath.startsWith("build/"))) {
    throw new Error(`Refusing to treat build artifact as project source file: ${relativePath}`);
  }

  if (requireGleamExt && !relativePath.endsWith(".gleam")) {
    throw new Error(`Expected a .gleam source file, got: ${relativePath}`);
  }

  if (mustExist) {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(candidate);
    } catch {
      throw new Error(`Gleam source file not found: ${relativePath}`);
    }
    if (!stat.isFile()) {
      throw new Error(`Expected a file, not a directory: ${relativePath}`);
    }
  }

  return { root, absolutePath: candidate, relativePath };
}

export function listProjectGleamFiles(root: string): string[] {
  const canonRoot = canonicalizePath(root);
  const files: string[] = [];

  function walk(dir: string): void {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        continue;
      }
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) {
          continue;
        }
        // Skip any child directory (including immediate children) that is an independent Gleam project.
        if (fs.existsSync(path.join(fullPath, "gleam.toml"))) {
          continue;
        }
        walk(fullPath);
      } else if (entry.isFile() && entry.name.endsWith(".gleam")) {
        files.push(fullPath);
      }
    }
  }

  walk(canonRoot);
  return files;
}

export function canonicalPathToUri(canonPath: string): string {
  return pathToFileURL(canonPath).href;
}

export function pathToUri(filePath: string): string {
  return canonicalPathToUri(canonicalizePath(filePath));
}

export function uriToPath(uri: string): string {
  if (uri.startsWith("file://")) {
    return canonicalizePath(fileURLToPath(uri));
  }
  return canonicalizePath(uri);
}

export function toPosixPath(p: string): string {
  return p.split(path.sep).join("/");
}

export function relativeToCanonicalRoot(canonRoot: string, canonFile: string): string {
  const rel = path.relative(canonRoot, canonFile);
  if (!rel.startsWith("..") && !path.isAbsolute(rel)) {
    return toPosixPath(rel);
  }
  return toPosixPath(canonFile);
}

export function relativeToRoot(root: string, filePath: string): string {
  return relativeToCanonicalRoot(canonicalizePath(root), canonicalizePath(filePath));
}
