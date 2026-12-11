import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const REVISION = "43d50c6b75a71b04622b3e944a33d720e55b472e";
export const REPOSITORY = "https://github.com/lustre-labs/lustre";
const pathFile = "src/lustre/vdom/path.gleam";
const diffFile = "src/lustre/vdom/diff.gleam";

export const git = (root, ...args) => execFileSync("/usr/bin/git", [
  "-c", "core.hooksPath=/dev/null", "-C", root, ...args,
], {
  encoding: "utf8",
  env: { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
});

const read = (root, file) => readFileSync(join(root, file), "utf8");
const lines = (source) => source.trimEnd().split("\n");
const call = (name, args) => ({ name, args });

function lineOf(root, file, prefix) {
  const index = lines(read(root, file)).findIndex((line) => line.startsWith(prefix));
  if (index < 0) throw new Error(`Missing source anchor: ${file}: ${prefix}`);
  return index + 1;
}

export function workload(root) {
  if (git(root, "rev-parse", "HEAD").trim() !== REVISION || git(root, "status", "--porcelain")) {
    throw new Error("Use a clean checkout of Lustre v5.8.0 at the pinned revision.");
  }
  const files = git(root, "ls-files", "src", "test", "dev").trim().split("\n")
    .filter((file) => file.endsWith(".gleam"));
  const modules = files.map((file) => ({ file, source: read(root, file) }));
  const declaration = lineOf(root, pathFile, "pub fn add(");
  const sites = new Set();
  for (const { file, source } of modules) {
    lines(source).forEach((line, index) => {
      if (/\bpath\.add\b/.test(line) && !line.trimStart().startsWith("//")) sites.add(`${file}:${index + 1}`);
    });
  }
  const lookup = [
    {
      id: "outline", title: "Document outline",
      calls: {
        baseline: call("get_symbols_overview", { relative_path: pathFile, depth: 1 }),
        lsp: call("gleam_query", { action: "symbols", params: { file_path: pathFile } }),
      },
      judge(data) {
        const response = JSON.stringify(data);
        return ["Path", "Subtree", "add", "to_string"].every((name) => response.includes(`"${name}"`));
      },
    },
    {
      id: "search", title: "Workspace symbol search",
      calls: {
        baseline: call("find_symbol", { name_path_pattern: "split_subtree_path" }),
        lsp: call("gleam_query", { action: "workspace_symbols", params: { query: "split_subtree_path", limit: 50 } }),
      },
      judge: (data) => JSON.stringify(data).includes(pathFile) && JSON.stringify(data).includes("split_subtree_path"),
    },
    {
      id: "signature", title: "Typed function signature",
      calls: {
        baseline: call("find_symbol", { name_path_pattern: "/add", relative_path: pathFile, include_info: true }),
        lsp: call("gleam_query", { action: "hover", params: { file_path: pathFile, symbol: "add", line: declaration } }),
      },
      judge: (data, arm) => {
        const signature = arm === "baseline" ? data[0]?.info : data.type;
        return /\bfn\(Path, Int, String\) -> Path\b/.test(signature ?? "");
      },
    },
    {
      id: "references", title: "Cross-file references",
      calls: {
        baseline: call("find_referencing_symbols", { name_path: "add", relative_path: pathFile, max_answer_chars: 100000 }),
        lsp: call("gleam_query", { action: "references", params: { file_path: pathFile, symbol: "add", line: declaration, include_declaration: false, limit: 500 } }),
      },
      measure(data, arm) {
        const found = arm === "baseline"
          ? new Set(Object.entries(data).flatMap(([file, kinds]) =>
            Object.values(kinds).flatMap((refs) => refs.map((ref) => {
              const line = ref.content_around_reference?.match(/^ {2}>\s*(\d+):/m)?.[1];
              if (line === undefined) throw new Error("Missing marked line in Serena reference");
              return `${file}:${Number(line) + 1}`;
            }))))
          : new Set(data.references.map((ref) => `${ref.file}:${ref.line}`));
        return { expected: sites.size, found: found.size, correct: [...sites].filter((site) => found.has(site)).length };
      },
    },
    {
      id: "definition", title: "Definition from a call site",
      calls: {
        baseline: call("find_declaration", { relative_path: diffFile, regex: "path: path\\.(add)\\(", include_body: true }),
        lsp: call("gleam_query", {
          action: "definition",
          params: {
            file_path: diffFile, symbol: "path.add",
            line: lineOf(root, diffFile, "          path: path.add("),
          },
        }),
      },
      judge: (data, arm) => arm === "baseline"
        ? JSON.stringify(data).includes(pathFile) && JSON.stringify(data).includes("pub fn add(")
        : data.definitions.some((result) => result.file === pathFile && result.line === declaration),
    },
    {
      id: "package", title: "Offline dependency API",
      calls: {
        lsp: call("gleam_query", { action: "package_search", params: { package_name: "gleam_stdlib", module_name: "gleam/string", query: "starts_with" } }),
      },
      judge(data) {
        const response = JSON.stringify(data);
        return response.includes("gleam/string") && response.includes("starts_with");
      },
    },
  ];

  const renames = [
    {
      id: "rename-function", title: "Rename a cross-file function",
      revisionName: "append_child", symbol: "add", namePath: "add",
      line: declaration,
      replace: (source, file) => file === pathFile
        ? source.replace("pub fn add(", "pub fn append_child(")
        : source.replace(/\bpath\.add\b/g, "path.append_child"),
    },
    {
      id: "rename-shared-function", title: "Rename a function with a shared name",
      revisionName: "render_path", symbol: "to_string", namePath: "to_string",
      line: lineOf(root, pathFile, "pub fn to_string("),
      replace: (source, file) => file === pathFile
        ? source.replace("pub fn to_string(", "pub fn render_path(").replace("do_matches(to_string(path)", "do_matches(render_path(path)")
        : source.replace(/\bpath\.to_string\b/g, "path.render_path"),
    },
    {
      id: "rename-variant", title: "Rename an opaque type variant",
      revisionName: "MemoBoundary", symbol: "Subtree", namePath: "Path/Subtree",
      line: lineOf(root, pathFile, "  Subtree("),
      replace: (source, file) => file === pathFile ? source.replace(/\bSubtree\b/g, "MemoBoundary") : source,
    },
  ].map((task) => {
    const expected = new Map();
    for (const { file, source } of modules) {
      const changed = task.replace(source, file);
      if (changed !== source) expected.set(file, changed);
    }
    const args = { file_path: pathFile, symbol: task.symbol, line: task.line, new_name: task.revisionName };
    return {
      id: task.id, title: task.title, expected,
      prompt: `In this Lustre checkout rename \`${task.symbol}\` in \`${pathFile}\` to \`${task.revisionName}\`. Update every Gleam reference, including tests. Preserve unrelated same-name symbols, comments, and formatting. Make the change in the checkout. The benchmark runs the compiler afterward.`,
      calls: {
        baseline: call("rename_symbol", { relative_path: pathFile, name_path: task.namePath, new_name: task.revisionName }),
        lsp: call("gleam_rename", args),
      },
    };
  });
  return {
    modules: modules.length,
    lines: modules.reduce((sum, item) => sum + item.source.split(/\n/).length - 1, 0),
    lookup,
    renames,
  };
}

export function verifyRename(root, expected) {
  const diff = git(root, "diff", "--name-only", "HEAD").trim();
  const untracked = git(root, "ls-files", "--others", "--exclude-standard").trim();
  const touched = new Set([diff, untracked].filter(Boolean).flatMap((list) => list.split("\n")));
  return {
    changedFiles: touched.size,
    exact: touched.size === expected.size
      && [...touched].every((file) => expected.has(file) && read(root, file) === expected.get(file)),
    expectedFiles: expected.size,
  };
}
