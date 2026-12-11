import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { GleamLspClient } from "../lsp-client.js";
import { checkOfflineDependencyReadiness } from "../packages.js";
import { createGleamMcpServer, type GleamMcpInstance } from "../server.js";
import { resolveGleamBinary } from "../workspace.js";
import { xxh3_64 } from "../xxh3.js";

function createFixtureProject(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gleam-mcp-test-"));
  fs.mkdirSync(path.join(dir, "src", "app"), { recursive: true });
  fs.mkdirSync(path.join(dir, "build", "packages", "demo_pkg", "src", "demo"), {
    recursive: true,
  });

  fs.writeFileSync(
    path.join(dir, "gleam.toml"),
    'name = "app"\nversion = "1.0.0"\n\n[dependencies]\n\n[dev-dependencies]\n',
  );
  fs.writeFileSync(
    path.join(dir, "build", "packages", "demo_pkg", "gleam.toml"),
    'name = "demo_pkg"\nversion = "1.4.2"\n',
  );
  fs.writeFileSync(
    path.join(dir, "build", "packages", "demo_pkg", "src", "demo", "math.gleam"),
    [
      "//// Arithmetic helpers for demo_pkg.",
      "",
      "/// Add two integers together.",
      "pub fn add(",
      "  left: Int,",
      "  right: Int,",
      ") -> Int {",
      "  left + right",
      "}",
      "",
      "/// A sign classification.",
      "pub type Sign {",
      "  Positive",
      "  Negative",
      "  Zero",
      "}",
      "",
    ].join("\n"),
  );

  fs.writeFileSync(
    path.join(dir, "src", "app", "user.gleam"),
    [
      "//// User domain models.",
      "",
      "/// The role assigned to a user.",
      "pub type Role {",
      "  Admin(level: Int)",
      "  Member",
      "  Guest",
      "}",
      "",
      "/// A user record.",
      "pub type User {",
      "  User(id: Int, name: String, role: Role)",
      "}",
      "",
      "pub type UserId =",
      "  Int",
      "",
      'pub const default_name = "anonymous"',
      "",
      "/// Build a guest user with the default name.",
      "pub fn guest(id: UserId) -> User {",
      "  User(id: id, name: default_name, role: Guest)",
      "}",
      "",
      "/// Format a short label for the user.",
      "pub fn describe(user: User) -> String {",
      "  case user.role {",
      "    Admin(_) -> user.name",
      "    Member -> user.name",
      "    Guest -> default_name",
      "  }",
      "}",
      "",
      "fn internal_helper(x: Int) -> Int {",
      "  x + 1",
      "}",
      "",
      "pub fn next_id(user: User) -> Int {",
      "  internal_helper(user.id)",
      "}",
      "",
    ].join("\n"),
  );

  fs.writeFileSync(
    path.join(dir, "src", "app.gleam"),
    [
      "import app/user.{",
      "  type User,",
      "  Admin,",
      "  User,",
      "}",
      "",
      "pub fn make_admin(id: Int, name: String) -> User {",
      "  User(id: id, name: name, role: Admin(level: 1))",
      "}",
      "",
      "pub fn main() -> String {",
      '  let u = make_admin(1, "ada")',
      "  let g = user.guest(2)",
      "  let _ = user.next_id(u)",
      "  let _ = u.name",
      "  user.describe(g)",
      "}",
      "",
    ].join("\n"),
  );

  return dir;
}

const QUERY_ACTIONS = new Set([
  "server_info",
  "symbols",
  "workspace_symbols",
  "definition",
  "type_definition",
  "hover",
  "references",
  "diagnostics",
  "code_actions",
  "packages",
  "package_search",
]);

const EDIT_ACTIONS = new Set(["format", "apply_code_action"]);

async function callJsonTool(client: Client, name: string, args: Record<string, unknown>) {
  let toolName = name;
  let toolArgs = args;
  if (name.startsWith("gleam_")) {
    const action = name.slice("gleam_".length);
    if (QUERY_ACTIONS.has(action)) {
      toolName = "gleam_query";
      toolArgs = { action, params: args };
    } else if (EDIT_ACTIONS.has(action)) {
      toolName = "gleam_edit";
      toolArgs = { action, params: args };
    }
  }
  const res = await client.callTool({ name: toolName, arguments: toolArgs });
  const content = res.content as Array<{ type: string; text?: string }>;
  const text = content[0]?.text ?? "";
  return {
    isError: Boolean(res.isError),
    text,
    data: res.isError ? undefined : (JSON.parse(text) as Record<string, unknown>),
  };
}

describe("gleam-mcp live integration with gleam lsp", () => {
  let fixtureDir: string;
  let gleamBin: string;
  let mcpInstance: GleamMcpInstance;
  let client: Client;

  before(async () => {
    gleamBin = resolveGleamBinary();
    fixtureDir = createFixtureProject();
    mcpInstance = createGleamMcpServer({
      gleamBin,
      defaultProjectRoot: fixtureDir,
      readOnly: false,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: "gleam-mcp-test-client", version: "0.1.0" });
    await Promise.all([
      mcpInstance.server.connect(serverTransport),
      client.connect(clientTransport),
    ]);
  });

  after(async () => {
    await client.close();
    await mcpInstance.close();
    fs.rmSync(fixtureDir, { recursive: true, force: true });
  });

  it("starts quickly without a 10s $/progress stall and reports capabilities", async () => {
    const t0 = performance.now();
    const res = await callJsonTool(client, "gleam_server_info", {});
    const elapsed = performance.now() - t0;

    assert.equal(res.isError, false, res.text);
    assert.ok(elapsed < 4000, `Expected fast startup (<4s), got ${elapsed.toFixed(0)}ms`);
    assert.ok(String(res.data?.["gleamVersion"]).startsWith("gleam "));
    const caps = res.data?.["capabilities"] as string[];
    assert.ok(caps.includes("definitionProvider"));
    assert.ok(caps.includes("referencesProvider"));
  });

  it("rejects empty symbol without hanging and fails loudly on invalid explicit project_root", async () => {
    const emptySym = await callJsonTool(client, "gleam_definition", {
      file_path: "src/app.gleam",
      symbol: "",
    });
    assert.equal(emptySym.isError, true);

    const badRoot = await callJsonTool(client, "gleam_server_info", {
      project_root: os.tmpdir(),
    });
    assert.equal(badRoot.isError, true);
    assert.match(badRoot.text, /Could not find gleam\.toml/);
  });

  it("lists sorted document symbols with visibility, TypeAlias, and Variant kinds", async () => {
    const res = await callJsonTool(client, "gleam_symbols", {
      file_path: "src/app/user.gleam",
    });
    assert.equal(res.isError, false, res.text);
    const symbols = res.data?.["symbols"] as Array<{
      name: string;
      kind: string;
      visibility: string;
      children: Array<{ name: string; kind: string; visibility: string }>;
    }>;
    assert.deepEqual(
      symbols.map((s) => s.name),
      ["Role", "User", "UserId", "default_name", "guest", "describe", "internal_helper", "next_id"],
    );
    assert.equal(symbols[0]?.children[0]?.kind, "Variant");
    assert.equal(symbols[0]?.children[0]?.visibility, "pub");
    assert.equal(symbols[0]?.children[2]?.kind, "Variant");
    assert.equal(symbols[2]?.kind, "TypeAlias");
    assert.equal(symbols[6]?.visibility, "private");
    assert.equal(symbols[4]?.visibility, "pub");

    // Verify compact outline response (no pretty-printing, no redundant per-symbol file/lspKind/empty children).
    assert.equal(res.text.includes("\n"), false);
    const rawFirst = (res.data?.["symbols"] as Array<Record<string, unknown>>)[0];
    assert.equal("file" in (rawFirst ?? {}), false);
    assert.equal("lspKind" in (rawFirst ?? {}), false);

    // Surgical symbol body read without reading the whole file.
    const bodyRes = await callJsonTool(client, "gleam_symbols", {
      file_path: "src/app/user.gleam",
      symbol: "guest",
      include_body: true,
    });
    assert.equal(bodyRes.isError, false, bodyRes.text);
    const bodySyms = bodyRes.data?.["symbols"] as Array<{ name: string; body?: string }>;
    assert.equal(bodySyms.length, 1);
    assert.equal(bodySyms[0]?.name, "guest");
    assert.ok(bodySyms[0]?.body?.includes("User(id: id, name: default_name, role: Guest)"));

    // Nested variant filter via Type/Variant namePath.
    const variantRes = await callJsonTool(client, "gleam_symbols", {
      file_path: "src/app/user.gleam",
      symbol: "Role/Admin",
      include_body: true,
    });
    assert.equal(variantRes.isError, false, variantRes.text);
    const variantSyms = variantRes.data?.["symbols"] as Array<{ name: string; namePath?: string; body?: string }>;
    assert.equal(variantSyms.length, 1);
    assert.equal(variantSyms[0]?.namePath, "Role/Admin");
    assert.ok(variantSyms[0]?.body?.includes("Admin(level: Int)"));
  });

  it("searches workspace symbols and updates cached signatures when an imported module changes", async () => {
    const res = await callJsonTool(client, "gleam_workspace_symbols", {
      query: "admin",
      visibility: "pub",
    });
    assert.equal(res.isError, false, res.text);
    const symbols = res.data?.["symbols"] as Array<{ name: string; file: string }>;
    const names = symbols.map((s) => s.name);
    assert.ok(names.includes("Admin"));
    assert.ok(names.includes("make_admin"));

    // Pre-filtered slash-separated namePath query must still match nested variants.
    const pathQuery = await callJsonTool(client, "gleam_workspace_symbols", {
      query: "Role/Admin",
    });
    assert.equal(pathQuery.isError, false, pathQuery.text);
    const pathSyms = pathQuery.data?.["symbols"] as Array<{ name: string; namePath?: string }>;
    assert.ok(pathSyms.some((s) => s.namePath === "Role/Admin"));

    // Cross-file inferred signature cache invalidation regression:
    const depFile = path.join(fixtureDir, "src", "app", "dep_sig.gleam");
    const callerFile = path.join(fixtureDir, "src", "app", "caller_sig.gleam");
    fs.writeFileSync(depFile, "pub fn val() { 42 }\n");
    fs.writeFileSync(callerFile, "import app/dep_sig\npub fn forward() { dep_sig.val() }\n");

    try {
      const beforeSym = await callJsonTool(client, "gleam_symbols", {
        file_path: "src/app/caller_sig.gleam",
      });
      assert.equal(beforeSym.isError, false, beforeSym.text);
      const syms1 = beforeSym.data?.["symbols"] as Array<{ name: string; signature: string }>;
      assert.equal(syms1[0]?.signature, "fn() -> Int");

      // Change imported module return type from Int to String without touching caller_sig.gleam.
      fs.writeFileSync(depFile, 'pub fn val() { "now_string" }\n');

      const afterSym = await callJsonTool(client, "gleam_symbols", {
        file_path: "src/app/caller_sig.gleam",
      });
      assert.equal(afterSym.isError, false, afterSym.text);
      const syms2 = afterSym.data?.["symbols"] as Array<{ name: string; signature: string }>;
      assert.equal(syms2[0]?.signature, "fn() -> String");
    } finally {
      fs.rmSync(depFile, { force: true });
      fs.rmSync(callerFile, { force: true });
    }
  });

  it("resolves cross-module definition with body snippet, typeDefinition, and hover", async () => {
    const def = await callJsonTool(client, "gleam_definition", {
      file_path: "src/app.gleam",
      symbol: "user.guest",
      line: 13,
    });
    assert.equal(def.isError, false, def.text);
    const defs = def.data?.["definitions"] as Array<{ file: string; line: number; snippet: string }>;
    assert.equal(defs.length, 1);
    assert.equal(defs[0]?.file, "src/app/user.gleam");
    assert.equal(defs[0]?.line, 21);
    assert.ok(defs[0]?.snippet.includes("User(id: id, name: default_name, role: Guest)"));

    const typeDef = await callJsonTool(client, "gleam_type_definition", {
      file_path: "src/app.gleam",
      symbol: "u",
      line: 12,
    });
    assert.equal(typeDef.isError, false, typeDef.text);
    const tdefs = typeDef.data?.["definitions"] as Array<{ file: string; line: number }>;
    assert.equal(tdefs[0]?.file, "src/app/user.gleam");
    assert.equal(tdefs[0]?.line, 11);

    const hover = await callJsonTool(client, "gleam_hover", {
      file_path: "src/app.gleam",
      symbol: "user.guest",
      line: 13,
    });
    assert.equal(hover.isError, false, hover.text);
    assert.equal(hover.data?.["found"], true);
    assert.match(String(hover.data?.["type"]), /fn\(.*\) -> User/);
    assert.match(String(hover.data?.["docs"]), /Build a guest user/);
  });

  it("preserves multi-line import references and honors include_declaration=false for variants, fields, and locals", async () => {
    const withDecl = await callJsonTool(client, "gleam_references", {
      file_path: "src/app/user.gleam",
      symbol: "Role/Admin",
      include_declaration: true,
    });
    assert.equal(withDecl.isError, false, withDecl.text);
    const refsWith = withDecl.data?.["references"] as Array<{
      file: string;
      line: number;
      isImport: boolean;
      isDeclaration: boolean;
    }>;
    assert.ok(refsWith.some((r) => r.file === "src/app.gleam" && r.line === 3 && r.isImport));
    assert.ok(refsWith.some((r) => r.file === "src/app/user.gleam" && r.line === 5 && r.isDeclaration));

    const withoutDecl = await callJsonTool(client, "gleam_references", {
      file_path: "src/app/user.gleam",
      symbol: "Role/Admin",
      include_declaration: false,
    });
    assert.equal(withoutDecl.isError, false, withoutDecl.text);
    const refsWithout = withoutDecl.data?.["references"] as Array<{
      file: string;
      line: number;
      isImport: boolean;
      isDeclaration: boolean;
    }>;
    assert.ok(refsWithout.every((r) => !r.isDeclaration));
    assert.ok(refsWithout.some((r) => r.file === "src/app.gleam" && r.line === 3 && r.isImport));
    assert.ok(refsWithout.some((r) => r.file === "src/app.gleam" && r.line === 8));
    assert.ok(refsWithout.some((r) => r.file === "src/app/user.gleam" && r.line === 28));

    // Local variable `u` queried on its declaration (app.gleam:12) with include_declaration=false.
    const localRefs = await callJsonTool(client, "gleam_references", {
      file_path: "src/app.gleam",
      symbol: "u",
      line: 12,
      include_declaration: false,
    });
    assert.equal(localRefs.isError, false, localRefs.text);
    const lRefs = localRefs.data?.["references"] as Array<{ line: number; isDeclaration: boolean }>;
    assert.ok(lRefs.every((r) => r.line !== 12 && !r.isDeclaration));
    assert.ok(lRefs.some((r) => r.line === 14));
    assert.ok(lRefs.some((r) => r.line === 15));

    // Unused parameter and unused local variable must return 0 references when include_declaration=false.
    const unusedPath = path.join(fixtureDir, "src", "app", "unused_locals.gleam");
    fs.writeFileSync(
      unusedPath,
      "pub fn check(unused_param: Int) -> Int {\n  let unused_var = 1\n  0\n}\n",
    );
    try {
      const paramRefs = await callJsonTool(client, "gleam_references", {
        file_path: "src/app/unused_locals.gleam",
        symbol: "unused_param",
        line: 1,
        include_declaration: false,
      });
      assert.equal(paramRefs.isError, false, paramRefs.text);
      assert.equal(paramRefs.data?.["count"], 0);

      const varRefs = await callJsonTool(client, "gleam_references", {
        file_path: "src/app/unused_locals.gleam",
        symbol: "unused_var",
        line: 2,
        include_declaration: false,
      });
      assert.equal(varRefs.isError, false, varRefs.text);
      assert.equal(varRefs.data?.["count"], 0);
    } finally {
      fs.rmSync(unusedPath, { force: true });
    }
  });

  it("evicts deleted files cleanly without ghost references or rename ENOENT crashes", async () => {
    const tempFile = path.join(fixtureDir, "src", "app", "ephemeral.gleam");
    fs.writeFileSync(
      tempFile,
      "import app/user.{Admin}\npub fn ephemeral() { Admin(level: 9) }\n",
    );

    const beforeDelete = await callJsonTool(client, "gleam_references", {
      file_path: "src/app/user.gleam",
      symbol: "Role/Admin",
    });
    assert.equal(beforeDelete.isError, false, beforeDelete.text);
    const beforeFiles = (beforeDelete.data?.["references"] as Array<{ file: string }>).map(
      (r) => r.file,
    );
    assert.ok(beforeFiles.includes("src/app/ephemeral.gleam"));

    // Delete file on disk and verify gleam lsp restarts cleanly without ghost references or ENOENT.
    fs.rmSync(tempFile, { force: true });

    const afterDelete = await callJsonTool(client, "gleam_references", {
      file_path: "src/app/user.gleam",
      symbol: "Role/Admin",
    });
    assert.equal(afterDelete.isError, false, afterDelete.text);
    const afterFiles = (afterDelete.data?.["references"] as Array<{ file: string }>).map(
      (r) => r.file,
    );
    assert.equal(afterFiles.includes("src/app/ephemeral.gleam"), false);

    const dryRename = await callJsonTool(client, "gleam_rename", {
      file_path: "src/app/user.gleam",
      symbol: "Role/Admin",
      new_name: "SuperAdmin",
      dry_run: true,
    });
    assert.equal(dryRename.isError, false, dryRename.text);
  });

  it("syncs external disk edits, reports scoped vs project diagnostics, and blocks hidden network downloads", async () => {
    const appPath = path.join(fixtureDir, "src", "app.gleam");
    const original = fs.readFileSync(appPath, "utf8");

    try {
      const clean = await callJsonTool(client, "gleam_diagnostics", {});
      assert.equal(clean.isError, false, clean.text);
      assert.equal(clean.data?.["ok"], true);
      assert.equal(clean.data?.["projectOk"], true);

      // Dual-target check via target="all" checks both erlang and javascript cleanly.
      const cleanAll = await callJsonTool(client, "gleam_diagnostics", { target: "all" });
      assert.equal(cleanAll.isError, false, cleanAll.text);
      assert.equal(cleanAll.data?.["ok"], true);
      assert.equal(cleanAll.data?.["projectOk"], true);

      fs.writeFileSync(appPath, original.replace("user.guest(2)", 'user.guest("bad")'));

      // Querying diagnostics for clean user.gleam while app.gleam fails must clearly distinguish ok vs projectOk.
      const scopedClean = await callJsonTool(client, "gleam_diagnostics", {
        file_path: "src/app/user.gleam",
      });
      assert.equal(scopedClean.isError, false, scopedClean.text);
      assert.equal(scopedClean.data?.["ok"], true);
      assert.equal(scopedClean.data?.["projectOk"], false);
      assert.equal(scopedClean.data?.["otherFilesErrorCount"], 1);

      const broken = await callJsonTool(client, "gleam_diagnostics", {
        file_path: "src/app.gleam",
      });
      assert.equal(broken.isError, false, broken.text);
      assert.equal(broken.data?.["ok"], false);
      assert.equal(broken.data?.["errorCount"], 1);
      const diags = broken.data?.["diagnostics"] as Array<{ file: string; line: number; title: string }>;
      assert.equal(diags[0]?.file, "src/app.gleam");
      assert.equal(diags[0]?.line, 13);
      assert.equal(diags[0]?.title, "Type mismatch");
    } finally {
      fs.writeFileSync(appPath, original);
    }

    // Missing-dependency preflight prevents surprise hex.pm network attempts.
    const missingDepDir = fs.mkdtempSync(path.join(os.tmpdir(), "gleam-missing-dep-"));
    try {
      fs.mkdirSync(path.join(missingDepDir, "src"), { recursive: true });
      fs.writeFileSync(
        path.join(missingDepDir, "gleam.toml"),
        'name = "netcheck"\nversion = "1.0.0"\n[dependencies]\ngleam_stdlib = ">= 0.44.0 and < 2.0.0"\n',
      );
      fs.writeFileSync(path.join(missingDepDir, "src", "netcheck.gleam"), "pub fn main() { Nil }\n");
      const preflight = await callJsonTool(client, "gleam_diagnostics", {
        project_root: missingDepDir,
      });
      assert.equal(preflight.isError, true);
      assert.match(preflight.text, /Offline dependency check failed.*manifest\.toml/);
    } finally {
      fs.rmSync(missingDepDir, { recursive: true, force: true });
    }
  });

  it("supports dry-run and real cross-file gleam_rename plus gleam_format", async () => {
    const dryRename = await callJsonTool(client, "gleam_rename", {
      file_path: "src/app/user.gleam",
      symbol: "guest",
      new_name: "make_guest",
      dry_run: true,
    });
    assert.equal(dryRename.isError, false, dryRename.text);
    assert.equal(dryRename.data?.["dryRun"], true);
    assert.equal(dryRename.data?.["renamed"], false);
    assert.equal(dryRename.data?.["totalEdits"], 2);

    const appliedRename = await callJsonTool(client, "gleam_rename", {
      file_path: "src/app/user.gleam",
      symbol: "guest",
      new_name: "make_guest",
      dry_run: false,
      check: true,
    });
    assert.equal(appliedRename.isError, false, appliedRename.text);
    assert.equal(appliedRename.data?.["renamed"], true);
    const appliedFiles = appliedRename.data?.["files"] as Array<Record<string, unknown>>;
    assert.equal("preview" in (appliedFiles[0] ?? {}), false);
    const diagInfo = appliedRename.data?.["diagnostics"] as { ok: boolean; errorCount: number } | undefined;
    assert.equal(diagInfo?.ok, true);
    assert.equal(diagInfo?.errorCount, 0);
    assert.ok(fs.readFileSync(path.join(fixtureDir, "src", "app.gleam"), "utf8").includes("user.make_guest(2)"));

    const afterRename = await callJsonTool(client, "gleam_diagnostics", {});
    assert.equal(afterRename.data?.["ok"], true);

    const appPath = path.join(fixtureDir, "src", "app.gleam");
    const cleanSrc = fs.readFileSync(appPath, "utf8");
    fs.writeFileSync(appPath, cleanSrc.replace("let u = make_admin(1,", "let u   =   make_admin(1,"));

    const fmtCheck = await callJsonTool(client, "gleam_format", {
      file_path: "src/app.gleam",
      dry_run: true,
    });
    assert.equal(fmtCheck.isError, false, fmtCheck.text);
    assert.equal(fmtCheck.data?.["changed"], true);

    const fmtApply = await callJsonTool(client, "gleam_format", {
      file_path: "src/app.gleam",
      dry_run: false,
    });
    assert.equal(fmtApply.isError, false, fmtApply.text);
    assert.equal(fmtApply.data?.["changed"], true);
    assert.ok(fs.readFileSync(appPath, "utf8").includes("let u = make_admin(1,"));
  });

  it("issues version-bound action_id handles, rejects stale action_id, and applies fresh action_id", async () => {
    const helperPath = path.join(fixtureDir, "src", "app", "extra.gleam");
    const initial = [
      "import app/user",
      "",
      "pub fn label(u: user.User) -> String {",
      "  case u.role {",
      "    user.Admin(_) -> u.name",
      "  }",
      "}",
      "",
    ].join("\n");
    fs.writeFileSync(helperPath, initial);

    try {
      const listed = await callJsonTool(client, "gleam_code_actions", {
        file_path: "src/app/extra.gleam",
        line: 4,
        column: 3,
        end_line: 6,
      });
      assert.equal(listed.isError, false, listed.text);
      const actions = listed.data?.["actions"] as Array<{
        action_id: string;
        title: string;
        hasEdit: boolean;
      }>;
      const editable = actions.find((a) => a.hasEdit);
      assert.ok(editable, `Expected an editable code action, got: ${listed.text}`);

      // Modify file on disk so the old action_id becomes stale.
      fs.writeFileSync(helperPath, "// comment\n" + initial);
      const staleAttempt = await callJsonTool(client, "gleam_apply_code_action", {
        action_id: editable.action_id,
      });
      assert.equal(staleAttempt.isError, true);
      assert.match(staleAttempt.text, /Stale action_id/);

      // Re-list on updated file and apply cleanly with dry_run then real apply.
      const listedFresh = await callJsonTool(client, "gleam_code_actions", {
        file_path: "src/app/extra.gleam",
        line: 5,
        column: 3,
        end_line: 7,
      });
      assert.equal(listedFresh.isError, false, listedFresh.text);
      const freshAction = (
        listedFresh.data?.["actions"] as Array<{ action_id: string; title: string; hasEdit: boolean }>
      ).find((a) => a.hasEdit);
      assert.ok(freshAction);

      const dryApply = await callJsonTool(client, "gleam_apply_code_action", {
        action_id: freshAction.action_id,
        dry_run: true,
      });
      assert.equal(dryApply.isError, false, dryApply.text);
      assert.equal(dryApply.data?.["dryRun"], true);
      assert.equal(dryApply.data?.["applied"], false);

      const applied = await callJsonTool(client, "gleam_apply_code_action", {
        action_id: freshAction.action_id,
        dry_run: false,
      });
      assert.equal(applied.isError, false, applied.text);
      assert.equal(applied.data?.["applied"], true);
    } finally {
      fs.rmSync(helperPath, { force: true });
    }
  });

  it("lists installed packages and searches build/packages APIs offline", async () => {
    const pkgs = await callJsonTool(client, "gleam_packages", {});
    assert.equal(pkgs.isError, false, pkgs.text);
    const list = pkgs.data?.["packages"] as Array<{ name: string; version: string; modules: string[] }>;
    const demo = list.find((p) => p.name === "demo_pkg");
    assert.ok(demo);
    assert.equal(demo.version, "1.4.2");
    assert.deepEqual(demo.modules, ["demo/math"]);

    const search = await callJsonTool(client, "gleam_package_search", {
      package_name: "demo_pkg",
      module_name: "demo/math",
      query: "add",
    });
    assert.equal(search.isError, false, search.text);
    assert.equal(search.data?.["moduleDocs"], "Arithmetic helpers for demo_pkg.");
    const results = search.data?.["results"] as Array<{ name: string; signature: string; docs: string }>;
    assert.equal(results.length, 1);
    assert.equal(results[0]?.name, "add");
    assert.equal(results[0]?.signature, "pub fn add( left: Int, right: Int, ) -> Int");
    assert.equal(results[0]?.docs, "Add two integers together.");

    // Calling gleam_symbols on a build/packages file must not trigger a spurious LSP restart.
    const lspClient = mcpInstance.lspManager.getClient(fixtureDir);
    await lspClient.syncWorkspace();
    const depSyms = await callJsonTool(client, "gleam_symbols", {
      file_path: "build/packages/demo_pkg/src/demo/math.gleam",
    });
    assert.equal(depSyms.isError, false, depSyms.text);
    const revBefore = lspClient.workspaceRevision;
    await lspClient.syncWorkspace();
    assert.equal(lspClient.workspaceRevision, revBefore, "build/packages file must not trigger LSP restart");
  });

  it("omits mutating tools when readOnly is enabled and keeps upfront schema minimal", async () => {
    const rwListed = await client.listTools();
    const rwNames = rwListed.tools.map((t) => t.name).sort();
    assert.deepEqual(rwNames, ["gleam_edit", "gleam_query", "gleam_rename"]);
    const rwBytes = rwListed.tools.reduce(
      (sum, t) => sum + Buffer.byteLength(JSON.stringify(t), "utf8"),
      0,
    );
    assert.ok(rwBytes < 1600, `Expected compact 3-tool schema (<1600 B), got ${rwBytes} B`);

    // Verify help action, flat-param ergonomics, and write rejection inside gleam_query.
    const helpAll = await callJsonTool(client, "gleam_query", { action: "help" });
    assert.equal(helpAll.isError, false, helpAll.text);
    assert.ok(helpAll.text.includes("diagnostics"));
    const flatCall = await callJsonTool(client, "gleam_query", {
      action: "symbols",
      file_path: "src/app/user.gleam",
    });
    assert.equal(flatCall.isError, false, flatCall.text);
    const badQueryAction = await callJsonTool(client, "gleam_query", { action: "rename" });
    assert.equal(badQueryAction.isError, true);

    const roInstance = createGleamMcpServer({
      gleamBin,
      defaultProjectRoot: fixtureDir,
      readOnly: true,
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const roClient = new Client({ name: "gleam-mcp-ro-client", version: "0.1.0" });
    await Promise.all([roInstance.server.connect(st), roClient.connect(ct)]);
    try {
      const listed = await roClient.listTools();
      assert.deepEqual(
        listed.tools.map((t) => t.name),
        ["gleam_query"],
      );
      const blockedRename = await callJsonTool(roClient, "gleam_rename", {
        file_path: "src/app/user.gleam",
        symbol: "Role",
        new_name: "UserRole",
      });
      assert.equal(blockedRename.isError, true);
      assert.match(blockedRename.text, /read-only/);
    } finally {
      await roClient.close();
      await roInstance.close();
    }
  });

  it("tears down failed LSP initialize attempts cleanly instead of marking an uninitialized child ready", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gleam-fake-hang-"));
    const fakeBin = path.join(dir, "fake-gleam");
    fs.writeFileSync(path.join(dir, "gleam.toml"), 'name = "hang"\nversion = "1.0.0"\n');
    // Fake gleam binary that sleeps forever without replying to initialize.
    fs.writeFileSync(fakeBin, "#!/bin/sh\nexec sleep 30\n", { mode: 0o755 });

    const lsp = new GleamLspClient({
      gleamBin: fakeBin,
      root: dir,
      requestTimeoutMs: 250,
    });

    try {
      await assert.rejects(() => lsp.ensureStarted(), /timed out/);
      assert.equal(lsp.isReady(), false);
      assert.equal(lsp.isRunning(), false);

      // A second ensureStarted must NOT succeed against an uninitialized process.
      await assert.rejects(() => lsp.ensureStarted(), /timed out/);
      assert.equal(lsp.isReady(), false);
    } finally {
      await lsp.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects stale code actions on concurrent read sync and normalizes native workspace/symbol visibility", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gleam-mock-lsp-"));
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(path.join(dir, "gleam.toml"), 'name = "mock"\nversion = "1.0.0"\n');
    const fileA = path.join(dir, "src", "a.gleam");
    const fileB = path.join(dir, "src", "b.gleam");
    const fileC = path.join(dir, "src", "c.gleam");
    fs.writeFileSync(fileA, "pub type Choice {\n  Yes\n  No\n}\n");
    fs.writeFileSync(fileB, "pub fn target() {\n  123\n}\n");
    fs.writeFileSync(fileC, "pub fn first() { 1 }\npub fn other() { 2 }\n");

    // Mock LSP advertising workspaceSymbolProvider + codeActionProvider + renameProvider (with prepareProvider).
    const mockScript = path.join(dir, "mock-lsp.mjs");
    fs.writeFileSync(
      mockScript,
      `#!/usr/bin/env node
import { pathToFileURL } from "node:url";
const fileAUri = pathToFileURL(${JSON.stringify(fs.realpathSync(fileA))}).href;
const fileBUri = pathToFileURL(${JSON.stringify(fs.realpathSync(fileB))}).href;
const fileCUri = pathToFileURL(${JSON.stringify(fs.realpathSync(fileC))}).href;
let buf = Buffer.alloc(0);
function send(msg) {
  const b = Buffer.from(JSON.stringify(msg), "utf8");
  process.stdout.write(Buffer.concat([Buffer.from("Content-Length: " + b.length + "\\r\\n\\r\\n", "ascii"), b]));
}
process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (true) {
    const idx = buf.indexOf("\\r\\n\\r\\n");
    if (idx === -1) break;
    const m = buf.subarray(0, idx).toString("ascii").match(/Content-Length:\\s*(\\d+)/i);
    if (!m) break;
    const len = Number(m[1]);
    if (buf.length < idx + 4 + len) break;
    const msg = JSON.parse(buf.subarray(idx + 4, idx + 4 + len).toString("utf8"));
    buf = buf.subarray(idx + 4 + len);
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { capabilities: { documentSymbolProvider: true, workspaceSymbolProvider: true, codeActionProvider: true, hoverProvider: true, renameProvider: { prepareProvider: true } } } });
    } else if (msg.method === "textDocument/documentSymbol") {
      if (msg.params.textDocument.uri === fileAUri) {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: [{
            name: "Choice",
            kind: 5,
            range: { start: { line: 0, character: 0 }, end: { line: 3, character: 1 } },
            selectionRange: { start: { line: 0, character: 9 }, end: { line: 0, character: 15 } },
            children: [
              { name: "Yes", kind: 22, range: { start: { line: 1, character: 2 }, end: { line: 1, character: 5 } }, selectionRange: { start: { line: 1, character: 2 }, end: { line: 1, character: 5 } } },
              { name: "No", kind: 22, range: { start: { line: 2, character: 2 }, end: { line: 2, character: 4 } }, selectionRange: { start: { line: 2, character: 2 }, end: { line: 2, character: 4 } } },
            ],
          }],
        });
      } else if (msg.params.textDocument.uri === fileCUri) {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: [
            { name: "first", kind: 12, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 20 } }, selectionRange: { start: { line: 0, character: 7 }, end: { line: 0, character: 12 } } },
            { name: "other", kind: 12, range: { start: { line: 1, character: 0 }, end: { line: 1, character: 20 } }, selectionRange: { start: { line: 1, character: 7 }, end: { line: 1, character: 12 } } },
          ],
        });
      } else {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: [{
            name: "target",
            kind: 12,
            range: { start: { line: 0, character: 0 }, end: { line: 2, character: 1 } },
            selectionRange: { start: { line: 0, character: 7 }, end: { line: 0, character: 13 } },
          }],
        });
      }
    } else if (msg.method === "workspace/symbol") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: [{
          name: "Yes",
          kind: 22,
          containerName: "Choice",
          location: { uri: fileAUri, range: { start: { line: 1, character: 2 }, end: { line: 1, character: 5 } } },
        }],
      });
    } else if (msg.method === "textDocument/hover") {
      send({ jsonrpc: "2.0", id: msg.id, result: { contents: "\`\`\`gleam\\nInt\\n\`\`\`" } });
    } else if (msg.method === "textDocument/prepareRename") {
      setTimeout(() => {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { start: { line: 0, character: 7 }, end: { line: 0, character: 12 } },
        });
      }, 120);
    } else if (msg.method === "textDocument/rename") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          changes: {
            [fileCUri]: [{ range: { start: { line: 0, character: 7 }, end: { line: 0, character: 12 } }, newText: msg.params.newName }],
          },
        },
      });
    } else if (msg.method === "textDocument/codeAction") {
      // Delay response so the test can concurrently edit fileB and sync it via hover.
      setTimeout(() => {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: [{
            title: "Replace 123 with 456",
            kind: "quickfix",
            edit: {
              changes: {
                [fileBUri]: [{ range: { start: { line: 1, character: 2 }, end: { line: 1, character: 5 } }, newText: "456" }],
              },
            },
          }],
        });
      }, 120);
    } else if (msg.method === "shutdown") {
      send({ jsonrpc: "2.0", id: msg.id, result: null });
    } else if (msg.method === "exit") {
      process.exit(0);
    }
  }
});
`,
      { mode: 0o755 },
    );

    const mockInstance = createGleamMcpServer({
      gleamBin: mockScript,
      defaultProjectRoot: dir,
      readOnly: false,
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const mockClient = new Client({ name: "gleam-mock-client", version: "0.1.0" });
    await Promise.all([mockInstance.server.connect(st), mockClient.connect(ct)]);

    try {
      // 1. Native workspace/symbol must inherit pub visibility onto variant Yes inside pub type Choice.
      const ws = await callJsonTool(mockClient, "gleam_workspace_symbols", {
        query: "Yes",
        visibility: "pub",
      });
      assert.equal(ws.isError, false, ws.text);
      assert.equal(ws.data?.["mode"], "native-lsp");
      const syms = ws.data?.["symbols"] as Array<{
        name: string;
        namePath: string;
        kind: string;
        visibility: string;
      }>;
      assert.equal(syms.length, 1);
      assert.equal(syms[0]?.name, "Yes");
      assert.equal(syms[0]?.namePath, "Choice/Yes");
      assert.equal(syms[0]?.kind, "Variant");
      assert.equal(syms[0]?.visibility, "pub");

      // 2. Concurrent edit + hover sync during delayed gleam_code_actions must reject stale listing.
      const listPromise = callJsonTool(mockClient, "gleam_code_actions", {
        file_path: "src/a.gleam",
        line: 1,
        column: 1,
      });
      await new Promise((r) => setTimeout(r, 30));
      const editedB = "// editor\npub fn target() {\n  123\n}\n";
      fs.writeFileSync(fileB, editedB);
      await callJsonTool(mockClient, "gleam_hover", {
        file_path: "src/b.gleam",
        line: 2,
        column: 1,
      });
      const listRes = await listPromise;
      assert.equal(listRes.isError, true);
      assert.match(listRes.text, /Workspace changed while gleam lsp was computing code actions/);

      // 3. Same concurrent edit + hover sync during title-based gleam_apply_code_action must NOT corrupt fileB.
      const applyPromise = callJsonTool(mockClient, "gleam_apply_code_action", {
        file_path: "src/a.gleam",
        title: "Replace 123 with 456",
        line: 1,
        column: 1,
      });
      await new Promise((r) => setTimeout(r, 30));
      const editedB2 = "// editor 2\npub fn target() {\n  123\n}\n";
      fs.writeFileSync(fileB, editedB2);
      await callJsonTool(mockClient, "gleam_hover", {
        file_path: "src/b.gleam",
        line: 2,
        column: 1,
      });
      const applyRes = await applyPromise;
      assert.equal(applyRes.isError, true);
      assert.match(applyRes.text, /Workspace changed while gleam lsp was computing code actions/);
      assert.equal(fs.readFileSync(fileB, "utf8"), editedB2);

      // 4. Concurrent edit + hover sync during delayed prepareRename must NOT rename the wrong symbol.
      const renamePromise = callJsonTool(mockClient, "gleam_rename", {
        file_path: "src/c.gleam",
        symbol: "first",
        new_name: "renamed",
      });
      await new Promise((r) => setTimeout(r, 30));
      const swappedC = "pub fn other() { 2 }\npub fn first() { 1 }\n";
      fs.writeFileSync(fileC, swappedC);
      await callJsonTool(mockClient, "gleam_hover", {
        file_path: "src/c.gleam",
        line: 1,
        column: 8,
      });
      const renameRes = await renamePromise;
      assert.equal(renameRes.isError, true);
      assert.match(renameRes.text, /Workspace changed while gleam lsp was preparing rename/);
      assert.equal(fs.readFileSync(fileC, "utf8"), swappedC);

      // 5. Microtask boundary race: concurrent syncFile right when documentSymbols resolves
      // must be caught BEFORE resolving position so rename never renames the wrong symbol.
      const freshC = "pub fn first() { 1 }\npub fn other() { 2 }\n";
      fs.writeFileSync(fileC, freshC);
      const lspForMock = mockInstance.lspManager.getClient(dir);
      await lspForMock.syncWorkspace();
      const origDocSyms = lspForMock.documentSymbols.bind(lspForMock);
      let hookedOnce = false;
      lspForMock.documentSymbols = (absPath, opts) => {
        const p = origDocSyms(absPath, opts);
        if (!hookedOnce && absPath.endsWith("c.gleam")) {
          hookedOnce = true;
          // Register continuation before resolveTargetPosition resumes after await.
          void p.then(() => {
            fs.writeFileSync(fileC, swappedC);
            void lspForMock.syncFile(fileC);
          });
        }
        return p;
      };
      try {
        const boundaryRename = await callJsonTool(mockClient, "gleam_rename", {
          file_path: "src/c.gleam",
          symbol: "first",
          new_name: "renamed",
        });
        assert.equal(boundaryRename.isError, true);
        assert.match(boundaryRename.text, /Workspace changed/);
        assert.equal(fs.readFileSync(fileC, "utf8"), swappedC);
      } finally {
        lspForMock.documentSymbols = origDocSyms;
      }
    } finally {
      await mockClient.close();
      await mockInstance.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("matches real Gleam 1.19.2 local config_fingerprint hashes across all XXH3 length tiers and fails closed when missing or stale", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gleam-fp-parity-"));
    const rootDir = path.join(dir, "root");
    const childDir = path.join(dir, "child");
    fs.mkdirSync(path.join(rootDir, "src"), { recursive: true });
    fs.mkdirSync(path.join(childDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(childDir, "src", "child.gleam"), "pub fn val() { 1 }\n");
    fs.writeFileSync(
      path.join(rootDir, "gleam.toml"),
      'name = "root"\nversion = "1.0.0"\n[dependencies]\nchild = { path = "../child" }\n',
    );
    fs.writeFileSync(
      path.join(rootDir, "src", "root.gleam"),
      "import child\npub fn main() { child.val() }\n",
    );

    const fpPath = path.join(rootDir, "build", "packages", "child.config_fingerprint");
    const childTomlPath = path.join(childDir, "gleam.toml");

    try {
      // Test XXH3-64 parity against real gleam binary across 17..128, 129..240, >240, and >1024 byte files.
      const tomlVariants = [
        'name = "child"\nversion = "0.1.0"\n',
        'name = "child"\nversion = "0.1.0"\n' + "# " + "a".repeat(160) + "\n",
        'name = "child"\nversion = "0.1.0"\n' + "# " + "b".repeat(320) + "\n",
        'name = "child"\nversion = "0.1.0"\n' + "# " + "c".repeat(1200) + "\n",
      ];

      for (const content of tomlVariants) {
        fs.writeFileSync(childTomlPath, content);
        // Two check runs ensure Gleam generates/updates child.config_fingerprint.
        const r1 = spawnSync(gleamBin, ["check"], { cwd: rootDir, encoding: "utf8" });
        assert.equal(r1.status, 0, r1.stderr);
        const r2 = spawnSync(gleamBin, ["check"], { cwd: rootDir, encoding: "utf8" });
        assert.equal(r2.status, 0, r2.stderr);
        const gleamFp = fs.readFileSync(fpPath, "utf8").trim();
        const ours = xxh3_64(Buffer.from(content, "utf8")).toString();
        assert.equal(ours, gleamFp, `XXH3-64 mismatch for ${content.length}-byte gleam.toml`);
      }

      // Now add a Hex dependency + valid manifest + packages.toml and verify missing/stale local fingerprint fails closed.
      fs.mkdirSync(path.join(rootDir, "build", "packages", "demo_hex"), { recursive: true });
      fs.writeFileSync(
        path.join(rootDir, "build", "packages", "demo_hex", "gleam.toml"),
        'name = "demo_hex"\nversion = "1.0.0"\n',
      );
      fs.writeFileSync(
        path.join(rootDir, "gleam.toml"),
        'name = "root"\nversion = "1.0.0"\n[dependencies]\nchild = { path = "../child" }\ndemo_hex = ">= 1.0.0 and < 2.0.0"\n',
      );
      fs.writeFileSync(
        path.join(rootDir, "manifest.toml"),
        [
          "packages = [",
          '  { name = "child", version = "0.1.0", build_tools = ["gleam"], requirements = [], source = "local", path = "../child" },',
          '  { name = "demo_hex", version = "1.0.0", build_tools = ["gleam"], requirements = [], source = "hex" },',
          "]",
          "",
          "[requirements]",
          'child = { path = "../child" }',
          'demo_hex = { version = ">= 1.0.0 and < 2.0.0" }',
          "",
        ].join("\n"),
      );
      fs.writeFileSync(
        path.join(rootDir, "build", "packages", "packages.toml"),
        '[packages]\nchild = "0.1.0"\ndemo_hex = "1.0.0"\n',
      );

      // Valid fingerprint present -> ready.
      const readyNow = checkOfflineDependencyReadiness(rootDir);
      assert.equal(readyNow.ready, true, readyNow.reasons.join("; "));

      // Modify local dep gleam.toml without updating fingerprint -> stale -> fails closed.
      const prevChild = fs.readFileSync(childTomlPath, "utf8");
      fs.writeFileSync(childTomlPath, prevChild + "# edited\n");
      const staleFp = checkOfflineDependencyReadiness(rootDir);
      assert.equal(staleFp.ready, false);
      assert.ok(staleFp.reasons.some((r) => r.includes("config fingerprint is stale")));

      // Remove fingerprint file entirely -> missing -> fails closed.
      fs.writeFileSync(childTomlPath, prevChild);
      fs.rmSync(fpPath, { force: true });
      const missingFp = checkOfflineDependencyReadiness(rootDir);
      assert.equal(missingFp.ready, false);
      assert.ok(missingFp.reasons.some((r) => r.includes("config fingerprint is missing")));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
