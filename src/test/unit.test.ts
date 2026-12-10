import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseGleamCheckOutput, stripAnsi } from "../diagnostics.js";
import { applyTextEdits, applyWorkspaceEdit, extractEditsByFile } from "../edits.js";
import { parseArgs } from "../index.js";
import {
  type DocumentSnapshot,
  encodeLspMessage,
  type GleamLspClient,
  LspFrameParser,
} from "../lsp-client.js";
import {
  checkOfflineDependencyReadiness,
  listInstalledPackages,
  parseGleamModulePublicApi,
  parseGleamTomlDeps,
  parseManifestVersions,
} from "../packages.js";
import {
  AmbiguousSymbolError,
  extractDefinitionSnippet,
  findEnclosingSymbol,
  findIdentifierColumnsOnLine,
  formatHover,
  isLineInImport,
  maskCommentsAndStrings,
  maskDocumentCommentsAndStrings,
  normalizeDocumentSymbols,
  resolvePosition,
  validateRangeEnd,
} from "../symbols.js";
import type { LspDocumentSymbol } from "../types.js";
import {
  canonicalizePath,
  isInsideDir,
  listProjectGleamFiles,
  pathToUri,
  resolveGleamBinary,
  resolveProjectFile,
} from "../workspace.js";

describe("LspFrameParser", () => {
  it("handles chunked delivery and multibyte UTF-8 payloads without frame corruption", () => {
    const parser = new LspFrameParser();
    const msg1 = { jsonrpc: "2.0", id: 1, result: { text: "Hello 🌍 — café 日本語" } };
    const msg2 = { jsonrpc: "2.0", method: "window/logMessage", params: { message: "ok" } };

    const combined = Buffer.concat([encodeLspMessage(msg1), encodeLspMessage(msg2)]);
    const received: unknown[] = [];
    for (let i = 0; i < combined.length; i += 3) {
      received.push(...parser.push(combined.subarray(i, i + 3)));
    }

    assert.equal(received.length, 2);
    assert.deepEqual(received[0], msg1);
    assert.deepEqual(received[1], msg2);
  });

  it("isolates malformed JSON frames without dropping sibling frames and rejects non-digit Content-Length", () => {
    const parser = new LspFrameParser();
    const m1 = encodeLspMessage({ jsonrpc: "2.0", id: 1, result: "first" });
    const badJson = Buffer.from("Content-Length: 5\r\n\r\n{bad!", "ascii");
    const badLen = Buffer.from("Content-Length: 10abc\r\n\r\n", "ascii");
    const m3 = encodeLspMessage({ jsonrpc: "2.0", id: 3, result: "third" });

    const res = parser.pushDetailed(Buffer.concat([m1, badJson, badLen, m3]));
    assert.equal(res.messages.length, 2);
    assert.deepEqual(res.messages[0], { jsonrpc: "2.0", id: 1, result: "first" });
    assert.deepEqual(res.messages[1], { jsonrpc: "2.0", id: 3, result: "third" });
    assert.equal(res.errors.length, 2);
  });
});

describe("parseGleamCheckOutput", () => {
  it("parses errors and warnings with ANSI codes stripped and keeps body text intact", () => {
    const root = "/tmp/demo_repo";
    const sample = [
      "\u001B[33mwarning\u001B[0m: Unused variable",
      "   ┌─ /tmp/demo_repo/src/app.gleam:11:7",
      "   │",
      "11 │   let unused_var = u.name",
      "   │       ^^^^^^^^^^ This variable is never used",
      "",
      "error: Type mismatch",
      "  ┌─ src/app.gleam:9:22",
      "  │",
      '9 │   let g = user.guest("oops")',
      "  │                      ^^^^^^",
      "",
      "Checking the type annotations above shows Int vs String.",
      "   Compiled in 0.12s",
    ].join("\n");

    const parsed = parseGleamCheckOutput(sample, root);
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0]?.severity, "warning");
    assert.equal(parsed[0]?.file, "src/app.gleam");
    assert.equal(parsed[0]?.line, 11);
    assert.equal(parsed[1]?.severity, "error");
    assert.equal(parsed[1]?.file, "src/app.gleam");
    assert.equal(parsed[1]?.line, 9);
    assert.ok(parsed[1]?.message.includes("Checking the type annotations above"));
    assert.equal(stripAnsi("\u001B[31mred\u001B[0m"), "red");
  });

  it("handles errors without file location spans", () => {
    const sample = "error: Invalid gleam.toml\n\nExpected a string for name.";
    const parsed = parseGleamCheckOutput(sample, "/tmp/demo");
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0]?.severity, "error");
    assert.equal(parsed[0]?.file, undefined);
    assert.equal(parsed[0]?.title, "Invalid gleam.toml");
  });
});

describe("symbols and position resolution", () => {
  const sampleSource = [
    "pub type Role {",
    "  Admin(level: Int)",
    "  Guest",
    "}",
    "",
    "pub opaque type Secret {",
    "  Secret(token: String)",
    "}",
    "",
    "pub type Pair(",
    "  a,",
    ") = #(a, a)",
    "",
    "fn helper(x: Int) -> Int {",
    "  x + 1",
    "}",
    "",
    "pub fn make(id: Int) -> Role {",
    '  let _ = helper(id) // helper comment "helper"',
    "  Admin(level: id)",
    "}",
  ].join("\n");

  const rawSymbols: LspDocumentSymbol[] = [
    {
      name: "make",
      detail: "fn(Int) -> Role",
      kind: 12,
      range: { start: { line: 17, character: 0 }, end: { line: 20, character: 1 } },
      selectionRange: { start: { line: 17, character: 7 }, end: { line: 17, character: 11 } },
    },
    {
      name: "helper",
      detail: "fn(Int) -> Int",
      kind: 12,
      range: { start: { line: 13, character: 0 }, end: { line: 15, character: 1 } },
      selectionRange: { start: { line: 13, character: 3 }, end: { line: 13, character: 9 } },
    },
    {
      name: "Pair",
      detail: "#(a, a)",
      kind: 5,
      range: { start: { line: 9, character: 0 }, end: { line: 11, character: 11 } },
      selectionRange: { start: { line: 9, character: 9 }, end: { line: 9, character: 13 } },
    },
    {
      name: "Secret",
      kind: 5,
      range: { start: { line: 5, character: 0 }, end: { line: 7, character: 1 } },
      selectionRange: { start: { line: 5, character: 16 }, end: { line: 5, character: 22 } },
      children: [
        {
          name: "Secret",
          kind: 9,
          range: { start: { line: 6, character: 2 }, end: { line: 6, character: 23 } },
          selectionRange: { start: { line: 6, character: 2 }, end: { line: 6, character: 8 } },
        },
      ],
    },
    {
      name: "Role",
      kind: 5,
      range: { start: { line: 0, character: 0 }, end: { line: 3, character: 1 } },
      selectionRange: { start: { line: 0, character: 9 }, end: { line: 0, character: 13 } },
      children: [
        {
          name: "Admin",
          kind: 9,
          range: { start: { line: 1, character: 2 }, end: { line: 1, character: 19 } },
          selectionRange: { start: { line: 1, character: 2 }, end: { line: 1, character: 7 } },
          children: [
            {
              name: "level",
              detail: "Int",
              kind: 8,
              range: { start: { line: 1, character: 8 }, end: { line: 1, character: 18 } },
              selectionRange: { start: { line: 1, character: 8 }, end: { line: 1, character: 13 } },
            },
          ],
        },
        {
          name: "Guest",
          kind: 22,
          range: { start: { line: 2, character: 2 }, end: { line: 2, character: 7 } },
          selectionRange: { start: { line: 2, character: 2 }, end: { line: 2, character: 7 } },
        },
      ],
    },
  ];

  it("sorts symbols, inherits pub/private onto variants, and detects multi-line TypeAlias", () => {
    const normalized = normalizeDocumentSymbols(rawSymbols, sampleSource, "src/app.gleam");
    assert.deepEqual(
      normalized.map((s) => s.name),
      ["Role", "Secret", "Pair", "helper", "make"],
    );
    // pub type Role exposes Admin, Guest, and level as pub.
    assert.equal(normalized[0]?.visibility, "pub");
    assert.equal(normalized[0]?.children[0]?.kind, "Variant");
    assert.equal(normalized[0]?.children[0]?.visibility, "pub");
    assert.equal(normalized[0]?.children[0]?.children[0]?.visibility, "pub");
    assert.equal(normalized[0]?.children[1]?.kind, "Variant");
    // pub opaque type Secret keeps its constructor private.
    assert.equal(normalized[1]?.visibility, "pub");
    assert.equal(normalized[1]?.children[0]?.visibility, "private");
    // Multi-line generic type alias.
    assert.equal(normalized[2]?.kind, "TypeAlias");
    assert.equal(normalized[3]?.visibility, "private");
  });

  it("rejects empty/whitespace symbols immediately without hanging", () => {
    assert.throws(() => findIdentifierColumnsOnLine("  let x = 1", ""), /non-empty/);
    assert.throws(() => findIdentifierColumnsOnLine("  let x = 1", "   "), /non-empty/);
    assert.throws(
      () => resolvePosition({ content: "let x = 1", symbols: [], symbol: "" }),
      /non-empty/,
    );
  });

  it("masks single-line and multiline string literals and comments while preserving UTF-16 columns", () => {
    const line = '  io.println("name: \\"name\\"" <> u.name) // name';
    assert.equal(maskCommentsAndStrings(line).length, line.length);
    assert.deepEqual(findIdentifierColumnsOnLine(line, "name"), [35]);
    assert.deepEqual(findIdentifierColumnsOnLine("  let g = user.guest(2)", "user.guest"), [15]);

    const multilineDoc = [
      'pub const text = "line one',
      "  missing_symbol inside multiline string",
      '  line three"',
      "pub fn ok() { 1 }",
    ].join("\n");
    const masked = maskDocumentCommentsAndStrings(multilineDoc);
    assert.equal(masked[1]?.includes("missing_symbol"), false);
    assert.throws(
      () => resolvePosition({ content: multilineDoc, symbols: [], symbol: "missing_symbol" }),
      /Could not find symbol/,
    );
  });

  it("detects single-line and multi-line formatted imports", () => {
    const lines = [
      "import gleam/io",
      "import app/user.{",
      "  type User,",
      "  Admin,",
      "}",
      "pub fn main() { Nil }",
    ];
    assert.equal(isLineInImport(lines, 0), true);
    assert.equal(isLineInImport(lines, 1), true);
    assert.equal(isLineInImport(lines, 2), true);
    assert.equal(isLineInImport(lines, 3), true);
    assert.equal(isLineInImport(lines, 4), true);
    assert.equal(isLineInImport(lines, 5), false);
  });

  it("anchors extractDefinitionSnippet around target lines deep in long functions", () => {
    const longLines = ["pub fn big() {"];
    for (let i = 2; i <= 59; i++) {
      longLines.push(`  let v${i} = ${i}`);
    }
    longLines.push("}");
    const content = longLines.join("\n");
    const syms = normalizeDocumentSymbols(
      [
        {
          name: "big",
          kind: 12,
          range: { start: { line: 0, character: 0 }, end: { line: 59, character: 1 } },
          selectionRange: { start: { line: 0, character: 7 }, end: { line: 0, character: 10 } },
        },
      ],
      content,
      "src/big.gleam",
    );

    const snip = extractDefinitionSnippet(content, 55, syms, 20);
    assert.ok(snip.startLine <= 55 && snip.endLine >= 55);
    assert.ok(snip.snippet.includes("55:   let v55 = 55"));
  });

  it("validates end ranges and resolves enclosing symbols and ambiguity", () => {
    const normalized = normalizeDocumentSymbols(rawSymbols, sampleSource, "src/app.gleam");
    assert.throws(
      () => resolvePosition({ content: sampleSource, symbols: normalized, symbol: "id" }),
      (err) => err instanceof AmbiguousSymbolError && err.candidates.length >= 2,
    );
    assert.equal(findEnclosingSymbol(normalized, 19, 11)?.namePath, "make");

    const endPos = validateRangeEnd("abc\ndefgh\nij", 1, 2, 2, undefined);
    assert.deepEqual(endPos, { line: 1, character: 5 });
    assert.throws(() => validateRangeEnd("abc\ndef", 2, 2, 1, 1), /precedes start/);
    assert.throws(() => validateRangeEnd("abc\ndef", 1, 1, 5, 1), /out of bounds/);

    const h = formatHover({ contents: "```gleam\nfn(Int) -> User\n```\nBuild a guest user.\n" });
    assert.equal(h.type, "fn(Int) -> User");
    assert.equal(h.docs, "Build a guest user.");

    // Shared record fields across multiple variants of one custom type resolve unambiguously.
    const sharedSrc = [
      "pub type Node {",
      "  Elem(children: List(Node))",
      "  Frag(children: List(Node))",
      "}",
      "",
    ].join("\n");
    const sharedSyms = normalizeDocumentSymbols(
      [
        {
          name: "Node",
          kind: 5,
          range: { start: { line: 0, character: 0 }, end: { line: 3, character: 1 } },
          selectionRange: { start: { line: 0, character: 9 }, end: { line: 0, character: 13 } },
          children: [
            {
              name: "Elem",
              kind: 9,
              range: { start: { line: 1, character: 2 }, end: { line: 1, character: 28 } },
              selectionRange: { start: { line: 1, character: 2 }, end: { line: 1, character: 6 } },
              children: [
                {
                  name: "children",
                  kind: 8,
                  range: { start: { line: 1, character: 7 }, end: { line: 1, character: 27 } },
                  selectionRange: { start: { line: 1, character: 7 }, end: { line: 1, character: 15 } },
                },
              ],
            },
            {
              name: "Frag",
              kind: 9,
              range: { start: { line: 2, character: 2 }, end: { line: 2, character: 28 } },
              selectionRange: { start: { line: 2, character: 2 }, end: { line: 2, character: 6 } },
              children: [
                {
                  name: "children",
                  kind: 8,
                  range: { start: { line: 2, character: 7 }, end: { line: 2, character: 27 } },
                  selectionRange: { start: { line: 2, character: 7 }, end: { line: 2, character: 15 } },
                },
              ],
            },
          ],
        },
      ],
      sharedSrc,
      "src/node.gleam",
    );
    const byBareField = resolvePosition({ content: sharedSrc, symbols: sharedSyms, symbol: "children" });
    assert.equal(byBareField.line, 2);
    assert.equal(byBareField.matchedBy, "documentSymbol:sharedField");
    const byTypeField = resolvePosition({ content: sharedSrc, symbols: sharedSyms, symbol: "Node/children" });
    assert.equal(byTypeField.line, 2);
    assert.equal(byTypeField.matchedBy, "documentSymbol:typeField");
  });
});

describe("edits", () => {
  it("applies multiple non-overlapping edits cleanly and preserves CRLF", () => {
    const input = "let a = 1\r\nlet b = 2\r\n";
    const out = applyTextEdits(input, [
      { range: { start: { line: 0, character: 4 }, end: { line: 0, character: 5 } }, newText: "alpha" },
      { range: { start: { line: 1, character: 4 }, end: { line: 1, character: 5 } }, newText: "beta" },
    ]);
    assert.equal(out, "let alpha = 1\r\nlet beta = 2\r\n");
  });

  it("rejects overlapping edits and paths outside project root or inside build/", () => {
    assert.throws(() =>
      applyTextEdits("abcdef", [
        { range: { start: { line: 0, character: 1 }, end: { line: 0, character: 4 } }, newText: "X" },
        { range: { start: { line: 0, character: 3 }, end: { line: 0, character: 5 } }, newText: "Y" },
      ]),
    );
    const root = path.resolve("/tmp/gleam_mcp_root");
    assert.throws(() =>
      extractEditsByFile({ changes: { [pathToUri("/tmp/other.gleam")]: [] } }, root),
    );
    assert.throws(() =>
      extractEditsByFile(
        { changes: { [pathToUri("/tmp/gleam_mcp_root/build/packages/foo/src/foo.gleam")]: [] } },
        root,
      ),
    );
  });

  it("rejects stale document versions and concurrent disk modifications", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gleam-edits-stale-"));
    const file = path.join(dir, "a.gleam");
    const initial = "pub fn old() { 1 }\n";
    fs.writeFileSync(file, initial);
    const canonFile = canonicalizePath(file);
    const uri = pathToUri(canonFile);
    const snap: DocumentSnapshot = {
      uri,
      path: canonFile,
      version: 2,
      content: initial,
      workspaceRevision: 1,
    };
    const fakeClient = {
      getDocumentSnapshot: () => snap,
      syncFile: async () => snap,
    } as unknown as GleamLspClient;

    try {
      // Stale version in documentChanges must be rejected.
      await assert.rejects(
        () =>
          applyWorkspaceEdit({
            edit: {
              documentChanges: [
                {
                  textDocument: { uri, version: 1 },
                  edits: [
                    {
                      range: { start: { line: 0, character: 7 }, end: { line: 0, character: 10 } },
                      newText: "renamed",
                    },
                  ],
                },
              ],
            },
            projectRoot: dir,
            client: fakeClient,
            dryRun: false,
            snapshots: new Map([[canonFile, snap]]),
          }),
        /Stale workspace edit/,
      );

      // Concurrent disk edit must be rejected without corrupting file.
      const modified = "// inserted by editor\npub fn old() { 1 }\n";
      fs.writeFileSync(file, modified);
      await assert.rejects(
        () =>
          applyWorkspaceEdit({
            edit: {
              changes: {
                [uri]: [
                  {
                    range: { start: { line: 0, character: 7 }, end: { line: 0, character: 10 } },
                    newText: "renamed",
                  },
                ],
              },
            },
            projectRoot: dir,
            client: fakeClient,
            dryRun: false,
            snapshots: new Map([[canonFile, snap]]),
          }),
        /changed on disk/,
      );
      assert.equal(fs.readFileSync(file, "utf8"), modified);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("commits all files before LSP sync so a failing syncFile does not leave partial renames", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gleam-edits-sync-"));
    const f1 = path.join(dir, "a.gleam");
    const f2 = path.join(dir, "b.gleam");
    fs.writeFileSync(f1, "pub fn old() { 1 }\n");
    fs.writeFileSync(f2, "pub fn use_old() { old() }\n");
    const c1 = canonicalizePath(f1);
    const c2 = canonicalizePath(f2);
    const s1: DocumentSnapshot = { uri: pathToUri(c1), path: c1, version: 1, content: fs.readFileSync(f1, "utf8"), workspaceRevision: 1 };
    const s2: DocumentSnapshot = { uri: pathToUri(c2), path: c2, version: 1, content: fs.readFileSync(f2, "utf8"), workspaceRevision: 1 };

    const failingSyncClient = {
      getDocumentSnapshot: (p: string) => (canonicalizePath(p) === c1 ? s1 : s2),
      syncFile: async () => {
        throw new Error("simulated lsp crash");
      },
    } as unknown as GleamLspClient;

    try {
      const summary = await applyWorkspaceEdit({
        edit: {
          changes: {
            [s1.uri]: [{ range: { start: { line: 0, character: 7 }, end: { line: 0, character: 10 } }, newText: "fresh" }],
            [s2.uri]: [{ range: { start: { line: 0, character: 19 }, end: { line: 0, character: 22 } }, newText: "fresh" }],
          },
        },
        projectRoot: dir,
        client: failingSyncClient,
        dryRun: false,
        snapshots: new Map([
          [c1, s1],
          [c2, s2],
        ]),
      });

      // Both files must be updated on disk despite syncFile failing, and warnings recorded.
      assert.equal(fs.readFileSync(f1, "utf8"), "pub fn fresh() { 1 }\n");
      assert.equal(fs.readFileSync(f2, "utf8"), "pub fn use_old() { fresh() }\n");
      assert.equal(summary.changedFiles, 2);
      assert.equal(summary.syncWarnings.length, 2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("restores both earlier files and a partially overwritten failing target on ENOSPC", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gleam-edits-rollback-"));
    const f1 = path.join(dir, "a.gleam");
    const f2 = path.join(dir, "b.gleam");
    const orig1 = "pub fn old() { 1 }\n";
    const orig2 = "pub fn use_old() { old() }\n";
    fs.writeFileSync(f1, orig1);
    fs.writeFileSync(f2, orig2);
    const c1 = canonicalizePath(f1);
    const c2 = canonicalizePath(f2);
    const s1: DocumentSnapshot = { uri: pathToUri(c1), path: c1, version: 1, content: orig1, workspaceRevision: 1 };
    const s2: DocumentSnapshot = { uri: pathToUri(c2), path: c2, version: 1, content: orig2, workspaceRevision: 1 };
    const fakeClient = {
      getDocumentSnapshot: (p: string) => (canonicalizePath(p) === c1 ? s1 : s2),
      syncFile: async () => s1,
    } as unknown as GleamLspClient;

    let callCount = 0;
    try {
      await assert.rejects(
        () =>
          applyWorkspaceEdit({
            edit: {
              changes: {
                [s1.uri]: [{ range: { start: { line: 0, character: 7 }, end: { line: 0, character: 10 } }, newText: "fresh" }],
                [s2.uri]: [{ range: { start: { line: 0, character: 19 }, end: { line: 0, character: 22 } }, newText: "fresh" }],
              },
            },
            projectRoot: dir,
            client: fakeClient,
            dryRun: false,
            snapshots: new Map([
              [c1, s1],
              [c2, s2],
            ]),
            commitFile: (targetPath, content) => {
              callCount += 1;
              if (callCount === 1) {
                fs.writeFileSync(targetPath, content, "utf8");
              } else {
                // Simulate partial overwrite / truncation before throwing ENOSPC.
                fs.writeFileSync(targetPath, "pub fn", "utf8");
                throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
              }
            },
          }),
        /restored all 2 attempted file\(s\)/,
      );

      assert.equal(fs.readFileSync(f1, "utf8"), orig1);
      assert.equal(fs.readFileSync(f2, "utf8"), orig2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("packages parser", () => {
  it("parses real Gleam-generated inline-table manifest.toml, [[packages]], and local path deps", () => {
    const realManifest = `
# This file was generated by Gleam
packages = [
  { name = "gleam_stdlib", version = "0.52.0", build_tools = ["gleam"], requirements = [], otp_app = "gleam_stdlib", source = "hex", outer_checksum = "ABC" },
  { name = "gleeunit", version = "1.2.0", build_tools = ["gleam"], requirements = ["gleam_stdlib"], otp_app = "gleeunit", source = "hex", outer_checksum = "DEF" },
]

[requirements]
gleam_stdlib = { version = ">= 0.44.0 and < 2.0.0" }
`;
    const versions = parseManifestVersions(realManifest);
    assert.equal(versions.get("gleam_stdlib"), "0.52.0");
    assert.equal(versions.get("gleeunit"), "1.2.0");

    // Single-line and empty manifest arrays.
    const singleLine = parseManifestVersions(
      'packages = [{ name = "single", version = "1.0.0" }]\n',
    );
    assert.equal(singleLine.get("single"), "1.0.0");
    const emptyArr = parseManifestVersions(
      'packages = []\n[other]\nitems = [\n  { name = "not_a_pkg", version = "9.9.9" },\n]\n',
    );
    assert.equal(emptyArr.size, 0);

    // Fail-closed offline dependency preflight checks.
    const pfDir = fs.mkdtempSync(path.join(os.tmpdir(), "gleam-preflight-"));
    try {
      fs.mkdirSync(path.join(pfDir, "build", "packages", "gleam_stdlib"), { recursive: true });
      fs.writeFileSync(
        path.join(pfDir, "gleam.toml"),
        'name = "pf"\nversion = "1.0.0"\n[dependencies]\ngleam_stdlib = ">= 0.44.0 and < 2.0.0"\n',
      );
      fs.writeFileSync(
        path.join(pfDir, "build", "packages", "gleam_stdlib", "gleam.toml"),
        'name = "gleam_stdlib"\nversion = "0.52.0"\n',
      );
      // Without manifest.toml, preflight must fail even though build/packages/gleam_stdlib exists.
      const noManifest = checkOfflineDependencyReadiness(pfDir);
      assert.equal(noManifest.ready, false);
      assert.ok(noManifest.reasons.some((r) => r.includes("manifest.toml")));

      // With manifest containing a missing transitive dep, preflight must also fail.
      fs.writeFileSync(path.join(pfDir, "build", "packages", "packages.toml"), '[packages]\ngleam_stdlib = "0.52.0"\n');
      fs.writeFileSync(
        path.join(pfDir, "manifest.toml"),
        'packages = [\n  { name = "gleam_stdlib", version = "0.52.0", source = "hex" },\n  { name = "transitive_dep", version = "1.0.0", source = "hex" },\n]\n\n[requirements]\ngleam_stdlib = { version = ">= 0.44.0 and < 2.0.0" }\n',
      );
      const missingTransitive = checkOfflineDependencyReadiness(pfDir);
      assert.equal(missingTransitive.ready, false);
      assert.ok(missingTransitive.reasons.some((r) => r.includes("transitive_dep")));

      // Valid Erlang/Rebar3 transitive Hex package (rebar.config, NO gleam.toml) must pass when in packages.toml.
      fs.mkdirSync(path.join(pfDir, "build", "packages", "pgo"), { recursive: true });
      fs.writeFileSync(path.join(pfDir, "build", "packages", "pgo", "rebar.config"), "{deps, []}.\n");
      fs.writeFileSync(
        path.join(pfDir, "manifest.toml"),
        'packages = [\n  { name = "gleam_stdlib", version = "0.52.0", source = "hex" },\n  { name = "pgo", version = "0.13.0", source = "hex" },\n]\n\n[requirements]\ngleam_stdlib = { version = ">= 0.44.0 and < 2.0.0" }\n',
      );
      fs.writeFileSync(
        path.join(pfDir, "build", "packages", "packages.toml"),
        '[packages]\ngleam_stdlib = "0.52.0"\npgo = "0.13.0"\n',
      );
      const validWithErlangDep = checkOfflineDependencyReadiness(pfDir);
      assert.equal(validWithErlangDep.ready, true, validWithErlangDep.reasons.join("; "));

      // Mismatch in packages.toml version must fail.
      fs.writeFileSync(
        path.join(pfDir, "build", "packages", "packages.toml"),
        '[packages]\ngleam_stdlib = "0.52.0"\npgo = "0.12.0"\n',
      );
      const wrongPkgToml = checkOfflineDependencyReadiness(pfDir);
      assert.equal(wrongPkgToml.ready, false);
      assert.ok(wrongPkgToml.reasons.some((r) => r.includes("packages.toml")));

      // Stale root gleam.toml constraint (changed from >= 0.44.0 to >= 0.53.0) must fail closed.
      fs.writeFileSync(
        path.join(pfDir, "build", "packages", "packages.toml"),
        '[packages]\ngleam_stdlib = "0.52.0"\npgo = "0.13.0"\n',
      );
      fs.writeFileSync(
        path.join(pfDir, "gleam.toml"),
        'name = "pf"\nversion = "1.0.0"\n[dependencies]\ngleam_stdlib = ">= 0.53.0 and < 1.0.0"\n',
      );
      const staleConstraint = checkOfflineDependencyReadiness(pfDir);
      assert.equal(staleConstraint.ready, false);
      assert.ok(staleConstraint.reasons.some((r) => r.includes("requirement changed")));

      // Local dependency's [dev-dependencies] (registry or local path) must NOT be required by root preflight.
      const localRoot = path.join(pfDir, "local_root");
      const localChild = path.join(pfDir, "local_child");
      fs.mkdirSync(path.join(localRoot, "src"), { recursive: true });
      fs.mkdirSync(path.join(localChild, "src"), { recursive: true });
      fs.writeFileSync(
        path.join(localRoot, "gleam.toml"),
        'name = "local_root"\nversion = "1.0.0"\n[dependencies]\nlocal_child = { path = "../local_child" }\n',
      );
      fs.writeFileSync(
        path.join(localChild, "gleam.toml"),
        'name = "local_child"\nversion = "0.1.0"\n[dev-dependencies]\ngleeunit = ">= 1.0.0 and < 2.0.0"\nmissing_local = { path = "./nope" }\n',
      );
      const localCheck = checkOfflineDependencyReadiness(localRoot);
      assert.equal(localCheck.ready, true, localCheck.reasons.join("; "));

      // Quoted dependency keys and quoted table headers must NOT bypass offline preflight.
      const quotedDir = path.join(pfDir, "quoted_dep");
      fs.mkdirSync(path.join(quotedDir, "src"), { recursive: true });
      fs.writeFileSync(
        path.join(quotedDir, "gleam.toml"),
        'name = "quoted_dep"\nversion = "1.0.0"\n\n["dependencies"]\n"gleam_stdlib" = ">= 0.44.0 and < 2.0.0"\n\n[\'dev-dependencies\']\n\'gleeunit\' = \'>= 1.0.0 and < 2.0.0\'\n',
      );
      const quotedParsed = parseGleamTomlDeps(
        fs.readFileSync(path.join(quotedDir, "gleam.toml"), "utf8"),
      );
      assert.equal(quotedParsed.parseErrors.length, 0);
      assert.equal(quotedParsed.deps.get("gleam_stdlib")?.constraint, ">= 0.44.0 and < 2.0.0");
      assert.equal(quotedParsed.devDeps.get("gleeunit")?.constraint, ">= 1.0.0 and < 2.0.0");
      const quotedCheck = checkOfflineDependencyReadiness(quotedDir);
      assert.equal(quotedCheck.ready, false);
      assert.ok(quotedCheck.reasons.some((r) => r.includes("gleam_stdlib")));

      // Dotted keys and sub-tables must also be parsed; unsupported dependency syntax must fail closed.
      const dottedParsed = parseGleamTomlDeps(
        'name = "dot"\ndependencies."gleam_stdlib" = ">= 0.44.0 and < 2.0.0"\n[dependencies."sub_local"]\npath = "./sub"\n',
      );
      assert.equal(dottedParsed.parseErrors.length, 0);
      assert.equal(dottedParsed.deps.get("gleam_stdlib")?.constraint, ">= 0.44.0 and < 2.0.0");
      assert.equal(dottedParsed.deps.get("sub_local")?.localPath, "./sub");

      // Unicode-escaped headers and dotted keys must NOT bypass offline preflight.
      const escapedDir = path.join(pfDir, "escaped_dep");
      fs.mkdirSync(path.join(escapedDir, "src"), { recursive: true });
      fs.writeFileSync(
        path.join(escapedDir, "gleam.toml"),
        'name = "escaped_dep"\nversion = "1.0.0"\n\n["\\u0064ependencies"]\n"gleam_stdlib" = ">= 0.44.0 and < 2.0.0"\n',
      );
      const escapedCheck = checkOfflineDependencyReadiness(escapedDir);
      assert.equal(escapedCheck.ready, false);
      assert.ok(escapedCheck.reasons.some((r) => r.includes("gleam_stdlib")));

      const escapedDotted = parseGleamTomlDeps(
        'name = "ed"\n"\\u0064ependencies"."\\U00000067leam_stdlib" = ">= 0.44.0 and < 2.0.0"\n',
      );
      assert.equal(escapedDotted.parseErrors.length, 0);
      assert.equal(escapedDotted.deps.get("gleam_stdlib")?.constraint, ">= 0.44.0 and < 2.0.0");

      // Multiline description containing [erlang] must NOT hide later dependencies,
      // and multiline Markdown links [Read docs](...) must NOT fail dependency-free projects.
      const multiDescDir = path.join(pfDir, "multi_desc");
      fs.mkdirSync(path.join(multiDescDir, "src"), { recursive: true });
      fs.writeFileSync(
        path.join(multiDescDir, "gleam.toml"),
        'name = "multi_desc"\nversion = "1.0.0"\ndescription = """\n[erlang]\n"""\ndependencies.gleam_stdlib = ">= 0.44.0 and < 2.0.0"\n',
      );
      const multiDescCheck = checkOfflineDependencyReadiness(multiDescDir);
      assert.equal(multiDescCheck.ready, false);
      assert.ok(multiDescCheck.reasons.some((r) => r.includes("gleam_stdlib")));

      const mdDescDir = path.join(pfDir, "md_desc");
      fs.mkdirSync(path.join(mdDescDir, "src"), { recursive: true });
      fs.writeFileSync(
        path.join(mdDescDir, "gleam.toml"),
        'name = "md_desc"\nversion = "1.0.0"\ndescription = """\n[Read docs](https://example.com)\n"""\n',
      );
      const mdDescCheck = checkOfflineDependencyReadiness(mdDescDir);
      assert.equal(mdDescCheck.ready, true, mdDescCheck.reasons.join("; "));

      // Invalid TOML or unsupported dependency value shapes must fail closed.
      const unsupportedDir = path.join(pfDir, "unsupported_toml");
      fs.mkdirSync(path.join(unsupportedDir, "src"), { recursive: true });
      fs.writeFileSync(
        path.join(unsupportedDir, "gleam.toml"),
        'name = "bad"\nversion = "1.0.0"\n[dependencies]\nfoo = 123\n',
      );
      const unsupportedCheck = checkOfflineDependencyReadiness(unsupportedDir);
      assert.equal(unsupportedCheck.ready, false);
      assert.ok(unsupportedCheck.reasons.some((r) => r.includes("unsupported dependency entry")));

      // Date-valued [dependencies] / [dev-dependencies] must not pass as empty tables.
      const dateDepParsed = parseGleamTomlDeps(
        'name = "date_table"\nversion = "1.0.0"\ndependencies = 1979-05-27T07:32:00Z\ndev-dependencies = 1979-05-27T07:32:00Z\n',
      );
      assert.equal(dateDepParsed.parseErrors.length, 2);
      assert.ok(dateDepParsed.parseErrors[0]?.includes("[dependencies] must be a TOML table"));
      assert.ok(dateDepParsed.parseErrors[1]?.includes("[dev-dependencies] must be a TOML table"));
    } finally {
      fs.rmSync(pfDir, { recursive: true, force: true });
    }

    const deps = parseGleamTomlDeps(`
name = "demo"
[dependencies]
gleam_stdlib = ">= 0.44.0 and < 2.0.0" # core
my_local = { path = "./local_dep" }
[dev-dependencies]
gleeunit = ">= 1.0.0 and < 2.0.0"
`);
    assert.equal(deps.deps.get("gleam_stdlib")?.constraint, ">= 0.44.0 and < 2.0.0");
    assert.equal(deps.deps.get("my_local")?.localPath, "./local_dep");
    assert.equal(deps.devDeps.get("gleeunit")?.isDev, true);

    // Verify local path dependency discovery.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gleam-local-dep-"));
    try {
      fs.mkdirSync(path.join(dir, "local_dep", "src"), { recursive: true });
      fs.writeFileSync(
        path.join(dir, "gleam.toml"),
        'name = "demo"\n[dependencies]\nmy_local = { path = "./local_dep" }\n',
      );
      fs.writeFileSync(path.join(dir, "local_dep", "gleam.toml"), 'name = "my_local"\nversion = "0.3.0"\n');
      fs.writeFileSync(path.join(dir, "local_dep", "src", "my_local.gleam"), "pub fn hi() { 1 }\n");
      const pkgs = listInstalledPackages(dir);
      const local = pkgs.find((p) => p.name === "my_local");
      assert.ok(local);
      assert.equal(local.source, "installed");
      assert.equal(local.version, "0.3.0");
      assert.deepEqual(local.modules, ["my_local"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles real gleam_stdlib multi-line @external attributes, bodyless functions, and bodyless external types", () => {
    const src = `
//// Standard dictionary module.

/// An external map type without constructors.
pub type Dict(key, value)

/// Reverse a list via FFI.
@external(
  erlang,
  "lists",
  "reverse",
)
@external(
  javascript,
  "../gleam_stdlib.mjs",
  "list_reverse",
)
pub fn reverse(list: List(a)) -> List(a)

/// Next function must not be swallowed.
pub fn length(list: List(a)) -> Int {
  0
}

/// Multi-line function whose closing paren and body brace share a line.
pub fn add(
  x: Int,
  y: Int,
) -> Int {
  x + y
}

/// An opaque counter.
pub opaque type Counter {
  Counter(value: Int)
}

/// Default step.
pub const step = 1
`;
    const parsed = parseGleamModulePublicApi(
      src,
      "gleam_stdlib",
      "gleam/dict",
      "build/packages/gleam_stdlib/src/gleam/dict.gleam",
    );
    assert.equal(parsed.moduleDocs, "Standard dictionary module.");
    assert.deepEqual(
      parsed.symbols.map((s) => [s.name, s.kind]),
      [
        ["Dict", "type"],
        ["reverse", "function"],
        ["length", "function"],
        ["add", "function"],
        ["Counter", "opaque_type"],
        ["step", "constant"],
      ],
    );
    assert.equal(parsed.symbols[0]?.signature, "pub type Dict(key, value)");
    assert.equal(parsed.symbols[0]?.docs, "An external map type without constructors.");
    assert.equal(parsed.symbols[1]?.signature, "pub fn reverse(list: List(a)) -> List(a)");
    assert.equal(parsed.symbols[1]?.docs, "Reverse a list via FFI.");
    assert.equal(parsed.symbols[2]?.signature, "pub fn length(list: List(a)) -> Int");
    assert.equal(parsed.symbols[2]?.docs, "Next function must not be swallowed.");
    assert.equal(parsed.symbols[3]?.signature, "pub fn add( x: Int, y: Int, ) -> Int");
    assert.equal(
      parsed.symbols[3]?.docs,
      "Multi-line function whose closing paren and body brace share a line.",
    );

    // Declaration-like text inside a multiline string must never be invented as public API.
    const multilineStringSrc = [
      "pub fn example() {",
      '  "',
      "/// fake doc",
      "pub fn fake() {",
      '  "',
      "}",
    ].join("\n");
    const parsedMulti = parseGleamModulePublicApi(
      multilineStringSrc,
      "demo",
      "demo/str",
      "build/packages/demo/src/demo/str.gleam",
    );
    assert.deepEqual(
      parsedMulti.symbols.map((s) => s.name),
      ["example"],
    );

    // Multiline string inside an attribute must close cleanly and preserve following docs and decls.
    const multilineAttrSrc = [
      "/// Legacy function doc.",
      '@deprecated("Use the newer',
      'function instead")',
      "pub fn old() { 1 }",
      "",
      "/// Next function doc.",
      "pub fn next() { 2 }",
    ].join("\n");
    const parsedAttr = parseGleamModulePublicApi(
      multilineAttrSrc,
      "demo",
      "demo/attr",
      "build/packages/demo/src/demo/attr.gleam",
    );
    assert.deepEqual(
      parsedAttr.symbols.map((s) => [s.name, s.docs]),
      [
        ["old", "Legacy function doc."],
        ["next", "Next function doc."],
      ],
    );
  });
});

describe("workspace security and CLI parsing", () => {
  it("blocks symlink-ancestor escape for non-existent files and rejects non-.gleam or invalid --gleam-bin", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "gleam-ws-sec-"));
    const proj = path.join(base, "proj");
    const outside = path.join(base, "outside");
    fs.mkdirSync(path.join(proj, "src"), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(proj, "gleam.toml"), 'name = "proj"\nversion = "1.0.0"\n');
    fs.writeFileSync(path.join(proj, ".env"), "SECRET=1\n");
    fs.symlinkSync(outside, path.join(proj, "link_dir"));

    try {
      // Non-existent file under symlink pointing outside root must NOT be considered inside root.
      assert.equal(isInsideDir(path.join(proj, "link_dir", "new.gleam"), proj), false);
      // Non-existent file inside real root IS inside root (even if passed via symlinked /tmp).
      assert.equal(isInsideDir(path.join(proj, "src", "missing.gleam"), proj), true);

      // Non-.gleam files and directories must be rejected by resolveProjectFile.
      assert.throws(() => resolveProjectFile(".env", proj), /Expected a \.gleam/);
      assert.throws(() => resolveProjectFile("src", proj, { requireGleamExt: false }), /not a directory/);

      // Explicit invalid --gleam-bin must throw instead of silently falling back to PATH.
      assert.throws(() => resolveGleamBinary("/nonexistent/fake-gleam-bin"), /not an executable file/);

      // Immediate child project with its own gleam.toml must be excluded from parent workspace scan.
      fs.mkdirSync(path.join(proj, "child", "src"), { recursive: true });
      fs.writeFileSync(path.join(proj, "child", "gleam.toml"), 'name = "child"\nversion = "1.0.0"\n');
      fs.writeFileSync(path.join(proj, "child", "src", "child.gleam"), "pub fn c() { 1 }\n");
      fs.writeFileSync(path.join(proj, "src", "main.gleam"), "pub fn m() { 1 }\n");
      const scanned = listProjectGleamFiles(proj);
      assert.equal(scanned.some((p) => p.endsWith("main.gleam")), true);
      assert.equal(scanned.some((p) => p.endsWith("child.gleam")), false);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("runs CLI entry when invoked through a bin symlink", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gleam-bin-link-"));
    const distIndex = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "index.js");
    const linkPath = path.join(tmp, "gleam-mcp");
    fs.symlinkSync(distIndex, linkPath);
    try {
      const out = execFileSync(process.execPath, [linkPath, "--version"], { encoding: "utf8" });
      assert.match(out.trim(), /^gleam-mcp \d+\.\d+\.\d+$/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("parses valid CLI flags and rejects malformed ones", () => {
    const parsed = parseArgs(["--read-only", "--project", "/tmp/p", "--timeout-ms", "5000", "--stdio"]);
    assert.equal(parsed.readOnly, true);
    assert.equal(parsed.projectRoot, "/tmp/p");
    assert.equal(parsed.timeoutMs, 5000);

    assert.throws(() => parseArgs(["--timeout-ms", "100"]), />= 500/);
    assert.throws(() => parseArgs(["--timeout-ms", "1000ms"]), />= 500/);
    assert.throws(() => parseArgs(["--project"]), /requires a directory/);
    assert.throws(() => parseArgs(["--bogus"]), /Unknown argument/);
  });
});
