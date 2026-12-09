import fs from "node:fs";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import { maskDocumentCommentsAndStrings } from "./symbols.js";
import type { PackageInfo, PackageSymbol } from "./types.js";
import { canonicalizePath, isInsideDir, toPosixPath } from "./workspace.js";
import { xxh3_64 } from "./xxh3.js";

export interface DeclaredDepEntry {
  name: string;
  constraint: string;
  localPath?: string | undefined;
  isDev: boolean;
}

export interface DeclaredDeps {
  deps: Map<string, DeclaredDepEntry>;
  devDeps: Map<string, DeclaredDepEntry>;
  parseErrors: string[];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype;
}

function parseDepTable(
  rawTable: unknown,
  sectionName: string,
  isDev: boolean,
  target: Map<string, DeclaredDepEntry>,
  parseErrors: string[],
): void {
  if (rawTable === undefined) return;
  if (!isPlainRecord(rawTable)) {
    parseErrors.push(`[${sectionName}] must be a TOML table`);
    return;
  }

  for (const [pkgName, val] of Object.entries(rawTable)) {
    if (typeof val === "string") {
      target.set(pkgName, {
        name: pkgName,
        constraint: val,
        isDev,
      });
      continue;
    }

    if (isPlainRecord(val)) {
      if (typeof val["path"] === "string") {
        const localPath = val["path"];
        target.set(pkgName, {
          name: pkgName,
          constraint: `path:${localPath}`,
          localPath,
          isDev,
        });
        continue;
      }
      if (typeof val["version"] === "string") {
        target.set(pkgName, {
          name: pkgName,
          constraint: val["version"],
          isDev,
        });
        continue;
      }
      if (typeof val["git"] === "string") {
        target.set(pkgName, {
          name: pkgName,
          constraint: JSON.stringify(val),
          isDev,
        });
        continue;
      }
    }

    parseErrors.push(`unsupported dependency entry "${pkgName}" in [${sectionName}]`);
  }
}

/**
 * Standards-compliant TOML 1.0 parser for `[dependencies]` and `[dev-dependencies]`
 * in `gleam.toml`. Records `parseErrors` on invalid TOML or unsupported dependency
 * value shapes so offline preflight fails closed.
 */
export function parseGleamTomlDeps(content: string): DeclaredDeps {
  const deps = new Map<string, DeclaredDepEntry>();
  const devDeps = new Map<string, DeclaredDepEntry>();
  const parseErrors: string[] = [];

  let doc: Record<string, unknown>;
  try {
    doc = parseToml(content);
  } catch (err) {
    parseErrors.push(
      `TOML parse error: ${err instanceof Error ? err.message : String(err)}`,
    );
    return { deps, devDeps, parseErrors };
  }

  parseDepTable(doc["dependencies"], "dependencies", false, deps, parseErrors);
  parseDepTable(doc["dev-dependencies"], "dev-dependencies", true, devDeps, parseErrors);
  return { deps, devDeps, parseErrors };
}

export interface ManifestPackageEntry {
  name: string;
  version: string;
  source: string | undefined;
  path: string | undefined;
  requirements: string[];
}

export interface ParsedManifest {
  packages: Map<string, ManifestPackageEntry>;
  requirements: Map<string, { version?: string; path?: string; git?: string; raw: string }>;
  parseError: string | undefined;
}

/**
 * Parse resolved package entries and `[requirements]` from `manifest.toml` using
 * TOML 1.0. Supports both Gleam-generated `packages = [ { ... }, ]` inline tables
 * and `[[packages]]` array-of-tables syntax uniformly.
 */
export function parseManifest(content: string): ParsedManifest {
  const packages = new Map<string, ManifestPackageEntry>();
  const requirements = new Map<string, { version?: string; path?: string; git?: string; raw: string }>();

  let doc: Record<string, unknown>;
  try {
    doc = parseToml(content);
  } catch (err) {
    return {
      packages,
      requirements,
      parseError: `TOML parse error: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const rawPackages = doc["packages"];
  if (Array.isArray(rawPackages)) {
    for (const item of rawPackages) {
      if (!isPlainRecord(item)) continue;
      const name = item["name"];
      const version = item["version"];
      if (typeof name !== "string" || typeof version !== "string") continue;
      const source = typeof item["source"] === "string" ? item["source"] : undefined;
      const pkgPath = typeof item["path"] === "string" ? item["path"] : undefined;
      const reqs = Array.isArray(item["requirements"])
        ? item["requirements"].filter((r): r is string => typeof r === "string")
        : [];
      packages.set(name, {
        name,
        version,
        source,
        path: pkgPath,
        requirements: reqs,
      });
    }
  }

  const rawReqs = doc["requirements"];
  if (isPlainRecord(rawReqs)) {
    for (const [depName, val] of Object.entries(rawReqs)) {
      if (typeof val === "string") {
        requirements.set(depName, { version: val, raw: val });
      } else if (isPlainRecord(val)) {
        const entry: { version?: string; path?: string; git?: string; raw: string } = {
          raw: JSON.stringify(val),
        };
        if (typeof val["version"] === "string") entry.version = val["version"];
        if (typeof val["path"] === "string") entry.path = val["path"];
        if (typeof val["git"] === "string") entry.git = val["git"];
        requirements.set(depName, entry);
      }
    }
  }

  return { packages, requirements, parseError: undefined };
}

export function parseManifestVersions(content: string): Map<string, string> {
  const parsed = parseManifest(content);
  const versions = new Map<string, string>();
  for (const [name, entry] of parsed.packages) {
    versions.set(name, entry.version);
  }
  return versions;
}

/**
 * Parse Gleam's `build/packages/packages.toml` `[packages]` section (`name = "version"`).
 */
export function parsePackagesToml(content: string): Map<string, string> {
  const installed = new Map<string, string>();
  let doc: Record<string, unknown>;
  try {
    doc = parseToml(content);
  } catch {
    return installed;
  }
  const pkgs = doc["packages"];
  if (isPlainRecord(pkgs)) {
    for (const [name, ver] of Object.entries(pkgs)) {
      if (typeof ver === "string") {
        installed.set(name, ver);
      }
    }
  }
  return installed;
}

function parsePackageFieldFromToml(tomlPath: string, field: "name" | "version"): string | undefined {
  try {
    const doc = parseToml(fs.readFileSync(tomlPath, "utf8"));
    const val = doc[field];
    return typeof val === "string" ? val : undefined;
  } catch {
    return undefined;
  }
}

function listPackageModules(pkgSrcDir: string): string[] {
  const modules: string[] = [];

  function walk(dir: string): void {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name.endsWith(".gleam")) {
        const rel = toPosixPath(path.relative(pkgSrcDir, full));
        modules.push(rel.slice(0, -".gleam".length));
      }
    }
  }

  walk(pkgSrcDir);
  return modules;
}

export interface OfflineDependencyCheck {
  ready: boolean;
  reasons: string[];
}

/**
 * Fail-closed offline dependency preflight before invoking `gleam check`.
 * - Includes root `[dependencies]` and `[dev-dependencies]`, but traverses only
 *   regular `[dependencies]` of local path dependencies (matching Gleam).
 * - Whenever any registry/git dependency is declared, verifies `manifest.toml`
 *   exists and parses cleanly, its `[requirements]` match current root
 *   constraints, local dependency requirements and XXH3-64 `.config_fingerprint`
 *   files are up to date, `build/packages/packages.toml` records every non-local
 *   manifest package at the exact locked version, and each package's directory
 *   exists under `build/packages/<name>` (supporting Gleam as well as
 *   Erlang/Rebar3/Mix Hex packages that have no `gleam.toml`).
 */
export function checkOfflineDependencyReadiness(projectRoot: string): OfflineDependencyCheck {
  const canonRoot = canonicalizePath(projectRoot);
  const gleamTomlPath = path.join(canonRoot, "gleam.toml");
  if (!fs.existsSync(gleamTomlPath)) {
    return { ready: true, reasons: [] };
  }

  const reasons: string[] = [];
  const rootDeclared = new Map<string, DeclaredDepEntry>();
  const registryDeps = new Set<string>();
  const localDepInfo = new Map<string, { dir: string; regularDepNames: string[] }>();
  const visitedLocalDirs = new Set<string>([canonRoot]);

  function collectDeps(dir: string, isRoot: boolean): void {
    const tomlPath = path.join(dir, "gleam.toml");
    if (!fs.existsSync(tomlPath)) {
      reasons.push(`missing gleam.toml in local dependency ${dir}`);
      return;
    }
    const parsed = parseGleamTomlDeps(fs.readFileSync(tomlPath, "utf8"));
    for (const parseErr of parsed.parseErrors) {
      reasons.push(`invalid or unsupported gleam.toml in ${tomlPath}: ${parseErr}`);
    }
    const entries = isRoot
      ? [...parsed.deps.values(), ...parsed.devDeps.values()]
      : [...parsed.deps.values()];

    if (isRoot) {
      for (const e of entries) {
        rootDeclared.set(e.name, e);
      }
    } else {
      const pkgName = parsePackageFieldFromToml(tomlPath, "name") ?? path.basename(dir);
      localDepInfo.set(pkgName, {
        dir,
        regularDepNames: Array.from(parsed.deps.keys()).sort(),
      });
    }

    for (const entry of entries) {
      if (entry.localPath) {
        const localDir = canonicalizePath(path.resolve(dir, entry.localPath));
        if (!fs.existsSync(localDir) || !fs.statSync(localDir).isDirectory()) {
          reasons.push(`missing local path dependency "${entry.name}" (${entry.localPath})`);
          continue;
        }
        if (!visitedLocalDirs.has(localDir)) {
          visitedLocalDirs.add(localDir);
          collectDeps(localDir, false);
        }
      } else {
        registryDeps.add(entry.name);
      }
    }
  }

  collectDeps(canonRoot, true);

  if (registryDeps.size === 0) {
    return { ready: reasons.length === 0, reasons };
  }

  const manifestPath = path.join(canonRoot, "manifest.toml");
  if (!fs.existsSync(manifestPath)) {
    reasons.push(
      `manifest.toml is missing while registry dependencies are declared (${Array.from(registryDeps).sort().join(", ")})`,
    );
    return { ready: false, reasons };
  }

  const manifest = parseManifest(fs.readFileSync(manifestPath, "utf8"));
  if (manifest.parseError) {
    reasons.push(`manifest.toml is invalid: ${manifest.parseError}`);
    return { ready: false, reasons };
  }
  if (manifest.packages.size === 0) {
    reasons.push("manifest.toml contains no resolved packages");
    return { ready: false, reasons };
  }

  if (manifest.requirements.size === 0 && rootDeclared.size > 0) {
    reasons.push("manifest.toml is missing a [requirements] section matching gleam.toml");
  } else {
    for (const [depName, declared] of Array.from(rootDeclared.entries()).sort((a, b) =>
      a[0].localeCompare(b[0]),
    )) {
      const locked = manifest.requirements.get(depName);
      if (!locked) {
        reasons.push(`declared dependency "${depName}" is missing from manifest.toml [requirements]`);
        continue;
      }
      if (declared.localPath) {
        if (!locked.path) {
          reasons.push(
            `dependency "${depName}" is a local path in gleam.toml (${declared.localPath}) but not locked as a path in manifest.toml`,
          );
        } else {
          const declaredCanon = canonicalizePath(path.resolve(canonRoot, declared.localPath));
          const lockedCanon = canonicalizePath(path.resolve(canonRoot, locked.path));
          if (declaredCanon !== lockedCanon) {
            reasons.push(
              `local dependency "${depName}" path changed (${declared.localPath} vs locked ${locked.path})`,
            );
          }
        }
      } else if (locked.version !== declared.constraint) {
        reasons.push(
          `dependency "${depName}" requirement changed in gleam.toml ("${declared.constraint}" vs locked "${locked.version ?? locked.raw}")`,
        );
      }
    }
    for (const lockedName of manifest.requirements.keys()) {
      if (!rootDeclared.has(lockedName)) {
        reasons.push(
          `manifest.toml [requirements] contains "${lockedName}" which is no longer declared in gleam.toml`,
        );
      }
    }
  }

  for (const [localName, info] of localDepInfo) {
    const manifestEntry = manifest.packages.get(localName);
    if (!manifestEntry) {
      reasons.push(`local dependency "${localName}" is missing from manifest.toml`);
      continue;
    }
    const lockedReqSet = new Set(manifestEntry.requirements);
    for (const req of info.regularDepNames) {
      if (!lockedReqSet.has(req)) {
        reasons.push(
          `local dependency "${localName}" requires "${req}" which is missing from manifest.toml`,
        );
      }
    }
  }

  for (const dep of Array.from(registryDeps).sort()) {
    if (!manifest.packages.has(dep)) {
      reasons.push(`declared dependency "${dep}" is missing from manifest.toml packages`);
    }
  }

  const packagesDir = path.join(canonRoot, "build", "packages");
  const packagesTomlPath = path.join(packagesDir, "packages.toml");
  let installedFromPackagesToml = new Map<string, string>();
  if (!fs.existsSync(packagesTomlPath)) {
    reasons.push("build/packages/packages.toml is missing");
  } else {
    installedFromPackagesToml = parsePackagesToml(fs.readFileSync(packagesTomlPath, "utf8"));
  }

  for (const [pkgName, entry] of Array.from(manifest.packages.entries()).sort((a, b) =>
    a[0].localeCompare(b[0]),
  )) {
    const isLocalSource = entry.source === "local" || localDepInfo.has(pkgName);
    if (isLocalSource) {
      const localDir = entry.path
        ? canonicalizePath(path.resolve(canonRoot, entry.path))
        : localDepInfo.get(pkgName)?.dir;
      const localTomlPath = localDir ? path.join(localDir, "gleam.toml") : undefined;
      if (!localDir || !localTomlPath || !fs.existsSync(localTomlPath)) {
        reasons.push(`local package "${pkgName}" directory or gleam.toml is missing`);
      } else {
        const localVer = parsePackageFieldFromToml(localTomlPath, "version");
        if (localVer && localVer !== entry.version) {
          reasons.push(
            `local package "${pkgName}" version mismatch: manifest.toml expects ${entry.version}, local gleam.toml has ${localVer}`,
          );
        }

        const fpPath = path.join(packagesDir, `${pkgName}.config_fingerprint`);
        if (!fs.existsSync(fpPath)) {
          reasons.push(
            `local package "${pkgName}" config fingerprint is missing (build/packages/${pkgName}.config_fingerprint)`,
          );
        } else {
          const expectedFp = xxh3_64(fs.readFileSync(localTomlPath)).toString();
          const recordedFp = fs.readFileSync(fpPath, "utf8").trim();
          if (recordedFp !== expectedFp) {
            reasons.push(
              `local package "${pkgName}" config fingerprint is stale in build/packages/${pkgName}.config_fingerprint (gleam.toml changed since last resolution)`,
            );
          }
        }
      }
      continue;
    }

    const pkgDir = path.join(packagesDir, pkgName);
    if (!fs.existsSync(pkgDir) || !fs.statSync(pkgDir).isDirectory()) {
      reasons.push(
        `package "${pkgName}" (${entry.version}) is not installed in build/packages/${pkgName}`,
      );
      continue;
    }

    const recordedVersion = installedFromPackagesToml.get(pkgName);
    if (!recordedVersion) {
      reasons.push(
        `package "${pkgName}" (${entry.version}) is missing from build/packages/packages.toml`,
      );
    } else if (recordedVersion !== entry.version) {
      reasons.push(
        `package "${pkgName}" version mismatch in build/packages/packages.toml: expected ${entry.version}, found ${recordedVersion}`,
      );
    }

    const pkgToml = path.join(pkgDir, "gleam.toml");
    if (fs.existsSync(pkgToml)) {
      const installedVersion = parsePackageFieldFromToml(pkgToml, "version");
      if (installedVersion && installedVersion !== entry.version) {
        reasons.push(
          `package "${pkgName}" version mismatch: manifest.toml expects ${entry.version}, build/packages/${pkgName}/gleam.toml has ${installedVersion}`,
        );
      }
    }
  }

  return { ready: reasons.length === 0, reasons };
}

export function listMissingRegistryDependencies(projectRoot: string): string[] {
  return checkOfflineDependencyReadiness(projectRoot).reasons;
}

export function listInstalledPackages(projectRoot: string): PackageInfo[] {
  const canonRoot = canonicalizePath(projectRoot);
  const gleamTomlPath = path.join(canonRoot, "gleam.toml");
  const manifestPath = path.join(canonRoot, "manifest.toml");
  const packagesDir = path.join(canonRoot, "build", "packages");

  const declared = fs.existsSync(gleamTomlPath)
    ? parseGleamTomlDeps(fs.readFileSync(gleamTomlPath, "utf8"))
    : {
        deps: new Map<string, DeclaredDepEntry>(),
        devDeps: new Map<string, DeclaredDepEntry>(),
        parseErrors: [],
      };

  const manifestVersions = fs.existsSync(manifestPath)
    ? parseManifestVersions(fs.readFileSync(manifestPath, "utf8"))
    : new Map<string, string>();

  const result = new Map<string, PackageInfo>();

  if (fs.existsSync(packagesDir) && fs.statSync(packagesDir).isDirectory()) {
    const entries = fs.readdirSync(packagesDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const pkgDir = path.join(packagesDir, entry.name);
      if (!isInsideDir(pkgDir, packagesDir)) continue;
      const srcDir = path.join(pkgDir, "src");
      const modules = fs.existsSync(srcDir) ? listPackageModules(srcDir) : [];
      const version =
        manifestVersions.get(entry.name) ??
        parsePackageFieldFromToml(path.join(pkgDir, "gleam.toml"), "version") ??
        declared.deps.get(entry.name)?.constraint ??
        declared.devDeps.get(entry.name)?.constraint;

      result.set(entry.name, {
        name: entry.name,
        version,
        source: "installed",
        isDev: !declared.deps.has(entry.name) && declared.devDeps.has(entry.name),
        path: toPosixPath(path.relative(canonRoot, pkgDir)),
        modules,
      });
    }
  }

  for (const dep of [...declared.deps.values(), ...declared.devDeps.values()]) {
    if (result.has(dep.name)) continue;

    if (dep.localPath) {
      const localDir = canonicalizePath(path.resolve(canonRoot, dep.localPath));
      const srcDir = path.join(localDir, "src");
      if (fs.existsSync(srcDir) && fs.statSync(srcDir).isDirectory()) {
        const modules = listPackageModules(srcDir);
        const version =
          manifestVersions.get(dep.name) ??
          parsePackageFieldFromToml(path.join(localDir, "gleam.toml"), "version") ??
          dep.constraint;
        result.set(dep.name, {
          name: dep.name,
          version,
          source: "installed",
          isDev: dep.isDev,
          path: toPosixPath(path.relative(canonRoot, localDir)),
          modules,
        });
        continue;
      }
    }

    result.set(dep.name, {
      name: dep.name,
      version: manifestVersions.get(dep.name) ?? dep.constraint,
      source: "declared-only",
      isDev: dep.isDev,
      path: undefined,
      modules: [],
    });
  }

  return Array.from(result.values()).sort((a, b) => a.name.localeCompare(b.name));
}

export interface ParsedModuleApi {
  packageName: string;
  moduleName: string;
  file: string;
  moduleDocs: string | undefined;
  symbols: PackageSymbol[];
}

function computeLineStartInString(lines: string[]): boolean[] {
  const result: boolean[] = [];
  let inString = false;

  for (const line of lines) {
    result.push(inString);
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]!;
      if (inString) {
        if (ch === "\\" && i + 1 < line.length) {
          i += 1;
          continue;
        }
        if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
        continue;
      }
      if (ch === "/" && line[i + 1] === "/") {
        break;
      }
    }
  }

  return result;
}

/**
 * Parse public declarations and doc comments from a Gleam module file without
 * invoking the compiler. Tracks multiline string state across the entire file
 * so declaration-like text inside multiline strings is never invented as API,
 * and multiline attribute strings close cleanly.
 */
export function parseGleamModulePublicApi(
  content: string,
  packageName: string,
  moduleName: string,
  relativeFile: string,
): ParsedModuleApi {
  const lines = content.split(/\r?\n/);
  const maskedLines = maskDocumentCommentsAndStrings(content);
  const startsInString = computeLineStartInString(lines);
  const moduleDocLines: string[] = [];
  const symbols: PackageSymbol[] = [];
  let pendingDocs: string[] = [];
  let inAttribute = false;
  let attrParenDepth = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const maskedLine = maskedLines[i] ?? "";
    const trimmed = line.trim();
    const trimmedMasked = maskedLine.trim();

    if (inAttribute) {
      attrParenDepth += countMaskedParenDelta(maskedLine);
      if (attrParenDepth <= 0) {
        inAttribute = false;
        attrParenDepth = 0;
      }
      continue;
    }

    if (startsInString[i]) {
      pendingDocs = [];
      continue;
    }

    if (trimmed.startsWith("////")) {
      moduleDocLines.push(trimmed.slice(4).replace(/^ /, ""));
      pendingDocs = [];
      continue;
    }

    if (trimmed.startsWith("///")) {
      pendingDocs.push(trimmed.slice(3).replace(/^ /, ""));
      continue;
    }

    if (trimmedMasked.startsWith("@")) {
      const delta = countMaskedParenDelta(maskedLine);
      if (delta > 0) {
        inAttribute = true;
        attrParenDepth = delta;
      }
      continue;
    }

    if (trimmed === "" || trimmed.startsWith("//")) {
      pendingDocs = [];
      continue;
    }

    if (!maskedLine.startsWith("pub ")) {
      pendingDocs = [];
      continue;
    }

    const docs = pendingDocs.length > 0 ? pendingDocs.join("\n").trim() : undefined;
    pendingDocs = [];

    const fnMatch = line.match(/^pub\s+fn\s+([a-z_][a-z0-9_]*)\b/);
    if (fnMatch) {
      const signature = collectFunctionSignature(lines, i, 16);
      symbols.push({
        packageName,
        moduleName,
        file: relativeFile,
        name: fnMatch[1]!,
        kind: "function",
        line: i + 1,
        signature,
        docs,
      });
      continue;
    }

    const opaqueMatch = line.match(/^pub\s+opaque\s+type\s+([A-Z][A-Za-z0-9_]*)\b/);
    if (opaqueMatch) {
      const signature = collectTypeHeader(lines, i, 8);
      symbols.push({
        packageName,
        moduleName,
        file: relativeFile,
        name: opaqueMatch[1]!,
        kind: "opaque_type",
        line: i + 1,
        signature,
        docs,
      });
      continue;
    }

    const typeMatch = line.match(/^pub\s+type\s+([A-Z][A-Za-z0-9_]*)\b/);
    if (typeMatch) {
      const typeInfo = classifyAndCollectType(lines, i, 20);
      symbols.push({
        packageName,
        moduleName,
        file: relativeFile,
        name: typeMatch[1]!,
        kind: typeInfo.kind,
        line: i + 1,
        signature: typeInfo.signature,
        docs,
      });
      continue;
    }

    const constMatch = line.match(/^pub\s+const\s+([a-z_][a-z0-9_]*)\b/);
    if (constMatch) {
      symbols.push({
        packageName,
        moduleName,
        file: relativeFile,
        name: constMatch[1]!,
        kind: "constant",
        line: i + 1,
        signature: line.trim(),
        docs,
      });
    }
  }

  return {
    packageName,
    moduleName,
    file: relativeFile,
    moduleDocs: moduleDocLines.length > 0 ? moduleDocLines.join("\n").trim() : undefined,
    symbols,
  };
}

function countMaskedParenDelta(maskedLine: string): number {
  let delta = 0;
  for (let i = 0; i < maskedLine.length; i++) {
    const ch = maskedLine[i]!;
    if (ch === "(") delta += 1;
    else if (ch === ")") delta -= 1;
  }
  return delta;
}

function startsNewTopLevelItem(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.startsWith("//") || trimmed.startsWith("@")) {
    return true;
  }
  return /^(?:pub\s+|fn\s+|type\s+|opaque\s+type\s+|const\s+|import\s+)/.test(raw);
}

function scanLineForBodyBrace(
  raw: string,
  initialParenDepth: number,
): { parenDepth: number; braceIdx: number } {
  let parenDepth = initialParenDepth;
  let inString = false;

  for (let c = 0; c < raw.length; c++) {
    const ch = raw[c]!;
    if (inString) {
      if (ch === "\\" && c + 1 < raw.length) {
        c += 1;
        continue;
      }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "/" && raw[c + 1] === "/") {
      break;
    }
    if (ch === "(") {
      parenDepth += 1;
    } else if (ch === ")" && parenDepth > 0) {
      parenDepth -= 1;
    } else if (ch === "{" && parenDepth <= 0) {
      return { parenDepth, braceIdx: c };
    }
  }

  return { parenDepth, braceIdx: -1 };
}

function collectFunctionSignature(lines: string[], startIdx: number, maxLines: number): string {
  const collected: string[] = [];
  const limit = Math.min(lines.length, startIdx + maxLines);
  let parenDepth = 0;

  for (let j = startIdx; j < limit; j++) {
    const raw = lines[j] ?? "";
    if (j > startIdx && parenDepth <= 0 && startsNewTopLevelItem(raw)) {
      break;
    }
    const scan = scanLineForBodyBrace(raw, parenDepth);
    parenDepth = scan.parenDepth;
    if (scan.braceIdx !== -1) {
      const prefix = raw.slice(0, scan.braceIdx).trim();
      if (prefix.length > 0) collected.push(prefix);
      break;
    }
    collected.push(raw.trim());
    if (parenDepth <= 0 && j + 1 < limit) {
      const next = lines[j + 1] ?? "";
      if (startsNewTopLevelItem(next)) {
        break;
      }
    }
  }
  return collected.join(" ").replace(/\s+/g, " ").trim();
}

function collectTypeHeader(lines: string[], startIdx: number, maxLines: number): string {
  const collected: string[] = [];
  const limit = Math.min(lines.length, startIdx + maxLines);
  let parenDepth = 0;

  for (let j = startIdx; j < limit; j++) {
    const raw = lines[j] ?? "";
    if (j > startIdx && parenDepth <= 0 && startsNewTopLevelItem(raw)) {
      break;
    }
    const scan = scanLineForBodyBrace(raw, parenDepth);
    parenDepth = scan.parenDepth;
    if (scan.braceIdx !== -1) {
      const prefix = raw.slice(0, scan.braceIdx).trim();
      if (prefix.length > 0) collected.push(prefix);
      break;
    }
    collected.push(raw.trim());
  }
  return collected.join(" ").replace(/\s+/g, " ").trim();
}

function classifyAndCollectType(
  lines: string[],
  startIdx: number,
  maxLines: number,
): { kind: "type" | "type_alias"; signature: string } {
  const limit = Math.min(lines.length, startIdx + maxLines);
  let parenDepth = 0;
  let opensBrace = false;
  let isAlias = false;

  for (let j = startIdx; j < limit; j++) {
    const raw = lines[j] ?? "";
    if (j > startIdx && parenDepth <= 0 && startsNewTopLevelItem(raw)) {
      break;
    }
    for (let c = 0; c < raw.length; c++) {
      const ch = raw[c]!;
      if (ch === "/" && raw[c + 1] === "/") break;
      if (ch === "(") parenDepth += 1;
      else if (ch === ")" && parenDepth > 0) parenDepth -= 1;
      else if (parenDepth === 0 && ch === "{") {
        opensBrace = true;
        break;
      } else if (parenDepth === 0 && ch === "=") {
        isAlias = true;
        break;
      }
    }
    if (opensBrace || isAlias) break;
  }

  if (isAlias) {
    const collected: string[] = [];
    for (let j = startIdx; j < Math.min(lines.length, startIdx + 8); j++) {
      const raw = lines[j] ?? "";
      if (j > startIdx && startsNewTopLevelItem(raw)) break;
      collected.push(raw.trim());
    }
    return {
      kind: "type_alias",
      signature: collected.join(" ").replace(/\s+/g, " ").trim(),
    };
  }

  if (opensBrace) {
    const collected: string[] = [];
    for (let j = startIdx; j < limit; j++) {
      const raw = lines[j] ?? "";
      collected.push(raw);
      if (raw.includes("}")) break;
    }
    return {
      kind: "type",
      signature: collected.join("\n").trim(),
    };
  }

  return {
    kind: "type",
    signature: collectTypeHeader(lines, startIdx, 6),
  };
}

export function searchInstalledPackages(options: {
  projectRoot: string;
  query?: string | undefined;
  packageName?: string | undefined;
  moduleName?: string | undefined;
  kind?: PackageSymbol["kind"] | undefined;
  limit?: number | undefined;
}): {
  packagesSearched: number;
  modulesSearched: number;
  moduleDocs: string | undefined;
  results: PackageSymbol[];
  truncated: boolean;
} {
  const canonRoot = canonicalizePath(options.projectRoot);
  const limit = options.limit ?? 50;

  const installed = listInstalledPackages(canonRoot).filter((p) => p.source === "installed");
  const targetPackages = options.packageName
    ? installed.filter((p) => p.name === options.packageName)
    : installed;

  const queryLower = options.query?.toLowerCase().trim();
  const matched: PackageSymbol[] = [];
  let modulesSearched = 0;
  let exactModuleDocs: string | undefined;

  for (const pkg of targetPackages) {
    if (!pkg.path) continue;
    const pkgDir = canonicalizePath(path.resolve(canonRoot, pkg.path));
    const pkgSrcDir = path.join(pkgDir, "src");
    const modules = options.moduleName
      ? pkg.modules.filter((m) => m === options.moduleName)
      : pkg.modules;

    for (const mod of modules) {
      const fullFile = path.join(pkgSrcDir, `${mod}.gleam`);
      if (!isInsideDir(fullFile, pkgSrcDir)) continue;
      let content: string;
      try {
        content = fs.readFileSync(fullFile, "utf8");
      } catch {
        continue;
      }
      modulesSearched += 1;
      const relFile = toPosixPath(path.relative(canonRoot, fullFile));
      const parsed = parseGleamModulePublicApi(content, pkg.name, mod, relFile);
      if (options.moduleName && mod === options.moduleName && parsed.moduleDocs) {
        exactModuleDocs = parsed.moduleDocs;
      }

      for (const sym of parsed.symbols) {
        if (options.kind && sym.kind !== options.kind) continue;
        if (queryLower) {
          const haystack = [
            sym.packageName,
            sym.moduleName,
            `${sym.moduleName}.${sym.name}`,
            sym.name,
            sym.signature,
            sym.docs ?? "",
          ]
            .join(" ")
            .toLowerCase();
          if (!haystack.includes(queryLower)) continue;
        }
        matched.push(sym);
      }
    }
  }

  if (queryLower) {
    matched.sort((a, b) => {
      const score = (s: PackageSymbol): number => {
        if (s.name.toLowerCase() === queryLower) return 0;
        if (`${s.moduleName}.${s.name}`.toLowerCase() === queryLower) return 0;
        if (s.name.toLowerCase().startsWith(queryLower)) return 1;
        if (s.name.toLowerCase().includes(queryLower)) return 2;
        return 3;
      };
      const diff = score(a) - score(b);
      if (diff !== 0) return diff;
      return a.moduleName.localeCompare(b.moduleName) || a.name.localeCompare(b.name);
    });
  }

  const truncated = matched.length > limit;
  return {
    packagesSearched: targetPackages.length,
    modulesSearched,
    moduleDocs: exactModuleDocs,
    results: matched.slice(0, limit),
    truncated,
  };
}
