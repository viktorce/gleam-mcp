import { execFileSync, spawn } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createGleamMcpServer } from "../dist/server.js";
import { renderBaselineHtml, renderSummaryCardHtml, summarizeBaseline } from "./baseline-report.mjs";
import { git, REPOSITORY, REVISION } from "./lustre.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const BUILT_INS = ["Bash", "Read", "Edit", "Write", "Grep", "Glob"];
const FORBIDDEN_GIT = [
  "commit", "merge", "rebase", "cherry-pick", "revert", "am", "reset", "checkout", "switch",
  "branch", "tag", "stash", "notes", "update-ref", "replace", "config", "remote", "worktree",
  "push", "fetch", "pull", "gc", "prune",
];
const LSP_TOOLS = [
  "gleam_apply_code_action", "gleam_code_actions", "gleam_definition", "gleam_diagnostics",
  "gleam_format", "gleam_hover", "gleam_package_search", "gleam_packages", "gleam_references",
  "gleam_rename", "gleam_server_info", "gleam_symbols", "gleam_type_definition", "gleam_workspace_symbols",
];

const { values } = parseArgs({
  options: {
    fixture: { type: "string" },
    gleam: { type: "string" },
    scratch: { type: "string" },
    sandbox: { type: "string" },
    claude: { type: "string" },
    model: { type: "string", default: "claude-haiku-5-5" },
    effort: { type: "string" },
    repeat: { type: "string", default: "3" },
    concurrency: { type: "string", default: "3" },
    budget: { type: "string", default: "0.50" },
    timeoutMs: { type: "string", default: "180000" },
    only: { type: "string" },
    out: { type: "string", default: join(root, "reports", "lustre-baseline") },
  },
});

const { fixture, gleam, scratch, sandbox, claude, model, effort } = values;
const repeat = Number(values.repeat);
const concurrency = Number(values.concurrency);
const budget = Number(values.budget);
const timeoutMs = Number(values.timeoutMs);

if (!(fixture && gleam && scratch && sandbox && claude && Number.isSafeInteger(repeat) && repeat > 0)) {
  throw new Error("Provide --fixture, --gleam, --scratch, --sandbox, --claude, and positive --repeat.");
}

const cleanFixture = realpathSync(fixture);
if (git(cleanFixture, "rev-parse", "HEAD").trim() !== REVISION || git(cleanFixture, "status", "--porcelain")) {
  throw new Error("Use a clean checkout of Lustre v5.8.0 at the pinned revision.");
}

const outDir = resolve(values.out);
if (!git(root, "check-ignore", outDir).trim()) {
  throw new Error("The report output directory must be ignored by Git.");
}
mkdirSync(outDir, { recursive: true });

const CLOSING =
  "Update every Gleam reference in the root package (`src/` and `test/`; leave `examples/` and `.ffi.mjs` files untouched). " +
  "Preserve unrelated same-name symbols, comments, and formatting (do not run `gleam format`). " +
  "Change nothing else. The project compiles with `gleam check --target erlang` and `gleam check --target javascript`, " +
  "run from the current directory. It must still compile for both targets when you are done. Do not create commits.";

const TASK_SPECS = [
  {
    id: "fn-path-add",
    type: "rename-function",
    typeTitle: "Rename function",
    file: "src/lustre/vdom/path.gleam",
    symbol: "add",
    newName: "append_child",
    prompt: `In this Lustre checkout, rename the function \`add\` in \`src/lustre/vdom/path.gleam\` to \`append_child\`. ${CLOSING}`,
  },
  {
    id: "fn-path-subtree",
    type: "rename-function",
    typeTitle: "Rename function",
    file: "src/lustre/vdom/path.gleam",
    symbol: "subtree",
    newName: "enter_subtree",
    prompt: `In this Lustre checkout, rename the function \`subtree\` in \`src/lustre/vdom/path.gleam\` to \`enter_subtree\`. ${CLOSING}`,
  },
  {
    id: "shared-fn-to-string",
    type: "rename-shared-fn",
    typeTitle: "Rename shared function",
    file: "src/lustre/vdom/path.gleam",
    symbol: "to_string",
    newName: "render_path",
    prompt: `In this Lustre checkout, rename the function \`to_string\` in \`src/lustre/vdom/path.gleam\` to \`render_path\`. ${CLOSING}`,
  },
  {
    id: "shared-fn-effect-none",
    type: "rename-shared-fn",
    typeTitle: "Rename shared function",
    file: "src/lustre/effect.gleam",
    symbol: "none",
    newName: "empty_effect",
    prompt: `In this Lustre checkout, rename the function \`none\` in \`src/lustre/effect.gleam\` to \`empty_effect\`. ${CLOSING}`,
  },
  {
    id: "type-path",
    type: "rename-type",
    typeTitle: "Rename type",
    file: "src/lustre/vdom/path.gleam",
    symbol: "Path",
    newName: "NodePath",
    prompt: `In this Lustre checkout, rename the custom type \`Path\` in \`src/lustre/vdom/path.gleam\` to \`NodePath\`. ${CLOSING}`,
  },
  {
    id: "type-effect",
    type: "rename-type",
    typeTitle: "Rename type",
    file: "src/lustre/effect.gleam",
    symbol: "Effect",
    newName: "SideEffect",
    prompt: `In this Lustre checkout, rename the custom type \`Effect\` in \`src/lustre/effect.gleam\` to \`SideEffect\`. ${CLOSING}`,
  },
  {
    id: "variant-fragment",
    type: "rename-variant",
    typeTitle: "Rename variant",
    file: "src/lustre/vdom/vnode.gleam",
    symbol: "Fragment",
    newName: "FragmentNode",
    prompt: `In this Lustre checkout, rename the variant \`Fragment\` of \`Element\` in \`src/lustre/vdom/vnode.gleam\` to \`FragmentNode\`. ${CLOSING}`,
  },
  {
    id: "variant-event",
    type: "rename-variant",
    typeTitle: "Rename variant",
    file: "src/lustre/vdom/vattr.gleam",
    symbol: "Event",
    newName: "EventAttr",
    prompt: `In this Lustre checkout, rename the variant \`Event\` of \`Attribute\` in \`src/lustre/vdom/vattr.gleam\` to \`EventAttr\`. ${CLOSING}`,
  },
  {
    id: "field-event-handler",
    type: "rename-field",
    typeTitle: "Rename record field",
    file: "src/lustre/vdom/vattr.gleam",
    symbol: "Attribute/Event/handler",
    oldField: "handler",
    newName: "event_handler",
    isField: true,
    prompt: `In this Lustre checkout, rename the record field \`handler\` on variant \`Event\` of type \`Attribute\` in \`src/lustre/vdom/vattr.gleam\` to \`event_handler\`. ${CLOSING}`,
  },
  {
    id: "field-patch-changes",
    type: "rename-field",
    typeTitle: "Rename record field",
    file: "src/lustre/vdom/patch.gleam",
    symbol: "Patch/Patch/changes",
    oldField: "changes",
    newName: "dom_changes",
    isField: true,
    prompt: `In this Lustre checkout, rename the record field \`changes\` on type \`Patch\` in \`src/lustre/vdom/patch.gleam\` to \`dom_changes\`. ${CLOSING}`,
  },
  {
    id: "const-path-root",
    type: "rename-const",
    typeTitle: "Rename constant",
    file: "src/lustre/vdom/path.gleam",
    symbol: "root",
    newName: "root_path",
    prompt: `In this Lustre checkout, rename the constant \`root\` in \`src/lustre/vdom/path.gleam\` to \`root_path\`. ${CLOSING}`,
  },
  {
    id: "const-error-nil",
    type: "rename-const",
    typeTitle: "Rename constant",
    file: "src/lustre/internals/constants.gleam",
    symbol: "error_nil",
    newName: "nil_error",
    prompt: `In this Lustre checkout, rename the constant \`error_nil\` in \`src/lustre/internals/constants.gleam\` to \`nil_error\`. ${CLOSING}`,
  },
];

const selectedTasks = TASK_SPECS.filter(
  (t) => !values.only || t.id === values.only || t.type === values.only,
);
if (selectedTasks.length === 0) {
  throw new Error(`Unknown --only filter: ${values.only}`);
}

const dataRoot = mkdtempSync(join(realpathSync(scratch), "baseline-"));

function makeEnv(directory, home) {
  return {
    PATH: [dirname(resolve(gleam)), dirname(process.execPath), "/opt/homebrew/bin", "/usr/bin", "/bin"].join(":"),
    HOME: home,
    TMPDIR: join(directory, "tmp"),
    XDG_CACHE_HOME: join(home, "cache"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
}

function offline(command, args) {
  return ["/usr/bin/sandbox-exec", ["-f", resolve(sandbox), command, ...args]];
}

function execOffline(command, args, cwd, env) {
  const [execBin, execArgs] = offline(command, args);
  return execFileSync(execBin, execArgs, {
    cwd,
    env,
    encoding: "utf8",
    timeout: 90_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

async function computeExpectedDiffs(tasks) {
  const expectedMap = new Map();
  let schemaBytes = 0;
  let toolCount = 0;

  for (const task of tasks) {
    const dir = mkdtempSync(join(dataRoot, "oracle-"));
    const proj = join(dir, "lustre");
    const home = join(dir, "home");
    cpSync(cleanFixture, proj, { recursive: true, verbatimSymlinks: true });
    mkdirSync(join(dir, "tmp"));
    mkdirSync(home, { recursive: true });
    const env = makeEnv(dir, home);
    const srv = createGleamMcpServer({ gleamBin: resolve(gleam), defaultProjectRoot: proj });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "oracle", version: "1.0.0" });
    await Promise.all([srv.server.connect(st), client.connect(ct)]);
    try {
      if (schemaBytes === 0) {
        const { tools } = await client.listTools();
        toolCount = tools.length;
        schemaBytes = tools.reduce((acc, t) => acc + Buffer.byteLength(JSON.stringify(t), "utf8"), 0);
      }
      const res = await client.callTool({
        name: "gleam_rename",
        arguments: { file_path: task.file, symbol: task.symbol, new_name: task.newName },
      });
      if (res.isError) {
        throw new Error(`Oracle rename failed for ${task.id}: ${res.content[0]?.text}`);
      }
      for (const target of ["erlang", "javascript"]) {
        execOffline(resolve(gleam), ["check", "--target", target], proj, env);
      }
      const diffFiles = git(proj, "diff", "--name-only", "HEAD").trim().split("\n").filter(Boolean);
      const expectedFiles = new Map();
      for (const f of diffFiles) {
        expectedFiles.set(f, readFileSync(join(proj, f), "utf8"));
      }
      expectedMap.set(task.id, expectedFiles);
    } finally {
      await client.close();
      await srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
  return { expectedMap, schemaBytes, toolCount };
}

function gradeCheckout(project, env, task, expectedFiles) {
  const diffRaw = git(project, "diff", "--name-only", "HEAD").trim();
  const untrackedRaw = git(project, "ls-files", "--others", "--exclude-standard").trim();
  const touched = new Set([diffRaw, untrackedRaw].filter(Boolean).flatMap((s) => s.split("\n")));

  let compiles = true;
  let compileDetail;
  try {
    for (const target of ["erlang", "javascript"]) {
      execOffline(resolve(gleam), ["check", "--target", target], project, env);
    }
  } catch (err) {
    compiles = false;
    compileDetail = String(err.stderr ?? err.message).split("\n").slice(-20).join("\n");
  }

  const sameFileSet =
    touched.size === expectedFiles.size && [...touched].every((f) => expectedFiles.has(f));

  let exact = sameFileSet && [...touched].every((f) => readFileSync(join(project, f), "utf8") === expectedFiles.get(f));

  if (!exact && task.isField && compiles && sameFileSet) {
    // Allow valid local binding name differences in pattern shorthand (e.g. `attr_name: attr_name` vs `attr_name: name`).
    const declText = readFileSync(join(project, task.file), "utf8");
    const hasNewLabel = new RegExp(`\\b${task.newName}:`).test(declText);
    const oldDeclStillPresent = new RegExp(`^\\s+(?:Attribute|Property|Event|Element|Fragment|Patch)\\([^)]*\\b${task.oldField}:`, "m").test(declText);
    if (hasNewLabel && !oldDeclStillPresent) {
      exact = true;
    }
  }

  if (!compiles) {
    return { changedFiles: touched.size, expectedFiles: expectedFiles.size, exact: false, outcome: "does-not-compile", detail: compileDetail };
  }
  let mismatchDetail;
  if (!exact) {
    const diffs = [];
    for (const f of touched) {
      if (!expectedFiles.has(f)) {
        diffs.push(`unexpected file: ${f}`);
      } else {
        const actualText = readFileSync(join(project, f), "utf8");
        const expText = expectedFiles.get(f);
        if (actualText !== expText) {
          const aLines = actualText.split("\n");
          const eLines = expText.split("\n");
          for (let i = 0; i < Math.max(aLines.length, eLines.length); i++) {
            if (aLines[i] !== eLines[i]) {
              diffs.push(`${f}:${i + 1} got=${JSON.stringify(aLines[i])} exp=${JSON.stringify(eLines[i])}`);
              break;
            }
          }
        }
      }
    }
    mismatchDetail = diffs.join(" | ") || `Expected ${expectedFiles.size} files, touched ${touched.size}`;
  }
  return {
    changedFiles: touched.size,
    expectedFiles: expectedFiles.size,
    exact,
    outcome: exact ? "passed" : "wrong-result",
    detail: mismatchDetail,
  };
}

async function runClaudeSession({ cwd, prompt, arm, mcpServerConfig, env }) {
  const mcpServers = arm === "lsp" ? { "gleam-mcp": mcpServerConfig } : {};
  const prefix = "mcp__gleam-mcp__";
  const allowed = [
    ...BUILT_INS,
    ...(arm === "lsp" ? LSP_TOOLS.map((name) => prefix + name) : []),
  ];
  const args = [
    "--print",
    prompt,
    "--model",
    model,
    ...(effort ? ["--effort", effort] : []),
    "--output-format",
    "stream-json",
    "--verbose",
    "--no-session-persistence",
    "--setting-sources",
    "",
    "--strict-mcp-config",
    "--mcp-config",
    JSON.stringify({ mcpServers }),
    "--tools",
    BUILT_INS.join(","),
    "--allowedTools",
    ...allowed,
    "--disallowedTools",
    ...FORBIDDEN_GIT.map((sub) => `Bash(git ${sub} *)`),
    "--permission-mode",
    "acceptEdits",
    "--max-budget-usd",
    String(budget),
  ];

  const started = performance.now();
  const child = spawn(resolve(claude), args, {
    cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });

  let init;
  let result;
  let stderr = "";
  let apiRetries = 0;
  let timedOut = false;
  let invalid;
  const toolCalls = {};
  let killTimer;

  const stop = (signal) => {
    if (!child.pid) return;
    try {
      process.kill(-child.pid, signal);
    } catch (err) {
      if (err.code !== "ESRCH") throw err;
    }
  };

  child.stderr.on("data", (chunk) => {
    stderr = (stderr + chunk).slice(-4000);
  });

  const rl = createInterface({ input: child.stdout });
  rl.on("line", (line) => {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      return;
    }
    if (event.type === "system" && event.subtype === "init") {
      init = event;
      const servers = event.mcp_servers ?? [];
      const expectedCount = arm === "lsp" ? 1 : 0;
      if (event.model !== model || servers.length !== expectedCount || Object.keys(event.memory_paths ?? {}).length > 0) {
        invalid = `Unexpected init state: model=${event.model}, servers=${servers.length}`;
        stop("SIGTERM");
      }
    } else if (event.type === "assistant" && !event.is_api_error_message && event.message?.model !== "<synthetic>") {
      for (const block of event.message?.content ?? []) {
        if (block.type === "tool_use") {
          toolCalls[block.name] = (toolCalls[block.name] ?? 0) + 1;
        }
      }
    } else if (event.type === "system" && event.subtype === "api_retry") {
      apiRetries += 1;
    } else if (event.type === "result") {
      result = event;
    }
  });

  const timer = setTimeout(() => {
    timedOut = true;
    stop("SIGINT");
    killTimer = setTimeout(() => stop("SIGKILL"), 5000);
  }, timeoutMs);

  try {
    await new Promise((resolveDone, rejectDone) => {
      child.once("error", rejectDone);
      child.once("close", resolveDone);
    });
  } finally {
    clearTimeout(timer);
    clearTimeout(killTimer);
    rl.close();
  }

  if (invalid) throw new Error(invalid);
  const usage = result?.usage ?? {};
  const lspCalls = Object.entries(toolCalls)
    .filter(([name]) => name.startsWith(prefix))
    .reduce((acc, [, n]) => acc + n, 0);
  const failedServer =
    arm === "lsp" && !init?.mcp_servers?.some(({ name, status }) => name === "gleam-mcp" && status === "connected");

  let failure = null;
  if (timedOut) failure = "time-limit";
  else if (result?.subtype === "error_max_budget_usd") failure = "budget-limit";
  else if (failedServer) failure = "server-failed";
  else if (result?.subtype !== "success" || result.is_error) failure = "error";

  return {
    failure,
    detail: failure ? (result?.result ?? stderr) : undefined,
    agentVersion: init?.claude_code_version ?? null,
    model: init?.model ?? model,
    wallMs: performance.now() - started,
    apiMs: result?.duration_api_ms ?? null,
    costUsd: result?.total_cost_usd ?? null,
    turns: result?.num_turns ?? null,
    apiRetries,
    toolCalls,
    lspCalls,
    inputTokens:
      (usage.input_tokens ?? 0) +
      (usage.cache_creation_input_tokens ?? 0) +
      (usage.cache_read_input_tokens ?? 0),
    cacheCreationInputTokens: usage.cache_creation_input_tokens ?? 0,
    cacheReadInputTokens: usage.cache_read_input_tokens ?? 0,
    outputTokens: usage.output_tokens ?? 0,
  };
}

async function runOneJob({ task, repetition, arm, expectedFiles }) {
  const dir = mkdtempSync(join(dataRoot, "sess-"));
  const proj = join(dir, "lustre");
  const home = join(dir, "home");
  try {
    cpSync(cleanFixture, proj, { recursive: true, verbatimSymlinks: true });
    mkdirSync(join(dir, "tmp"));
    mkdirSync(home, { recursive: true });
    const sandboxEnv = makeEnv(dir, home);
    const [mcpCmd, mcpArgs] = offline(process.execPath, [
      join(root, "dist", "index.js"),
      "--gleam-bin",
      resolve(gleam),
      "--project",
      proj,
    ]);
    const mcpServerConfig = {
      command: "/usr/bin/env",
      args: ["-i", ...Object.entries(sandboxEnv).map(([k, v]) => `${k}=${v}`), mcpCmd, ...mcpArgs],
    };

    const claudeEnv = {
      PATH: sandboxEnv.PATH,
      TMPDIR: sandboxEnv.TMPDIR,
      HOME: process.env.HOME,
      USER: process.env.USER,
      LOGNAME: process.env.LOGNAME,
      DISABLE_AUTOUPDATER: "1",
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
      ENABLE_TOOL_SEARCH: "false",
      ...(effort ? { CLAUDE_CODE_EFFORT_LEVEL: effort } : {}),
    };

    const run = await runClaudeSession({
      cwd: proj,
      prompt: task.prompt,
      arm,
      mcpServerConfig,
      env: claudeEnv,
    });
    const grade = run.failure
      ? { changedFiles: 0, expectedFiles: expectedFiles.size, exact: false, outcome: run.failure, detail: run.detail }
      : gradeCheckout(proj, sandboxEnv, task, expectedFiles);

    const record = {
      ...run,
      ...grade,
      task: task.id,
      type: task.type,
      typeTitle: task.typeTitle,
      arm,
      repetition,
    };
    const edits = (record.toolCalls.Edit ?? 0) + (record.toolCalls.Write ?? 0);
    console.log(
      `[rep ${repetition}] ${arm.padEnd(8)} ${task.id.padEnd(22)} ${record.outcome.padEnd(16)} ${(record.wallMs / 1000).toFixed(1).padStart(5)}s  $${(record.costUsd ?? 0).toFixed(3)}  turns=${String(record.turns ?? 0).padStart(2)}  edits=${String(edits).padStart(2)}  mcp=${record.lspCalls}`,
    );
    return record;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

try {
  console.log(`Preparing oracle expectations for ${selectedTasks.length} tasks...`);
  const { expectedMap, schemaBytes, toolCount } = await computeExpectedDiffs(selectedTasks);
  console.log(`Oracle ready (${toolCount} MCP tools, ${schemaBytes} B schema). Starting ${selectedTasks.length * repeat * 2} sessions (concurrency=${concurrency})...`);

  const jobs = [];
  for (let rep = 1; rep <= repeat; rep++) {
    for (const [idx, task] of selectedTasks.entries()) {
      const arms = (idx + rep) % 2 === 1 ? ["baseline", "lsp"] : ["lsp", "baseline"];
      for (const arm of arms) {
        jobs.push({ task, repetition: rep, arm, expectedFiles: expectedMap.get(task.id) });
      }
    }
  }

  const records = [];
  let cursor = 0;
  async function worker() {
    while (cursor < jobs.length) {
      const job = jobs[cursor++];
      const rec = await runOneJob(job);
      records.push(rec);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, () => worker()));

  const files = git(cleanFixture, "ls-files", "src", "test", "dev")
    .trim()
    .split("\n")
    .filter((f) => f.endsWith(".gleam"));
  const totalLines = files.reduce(
    (acc, f) => acc + readFileSync(join(cleanFixture, f), "utf8").split(/\n/).length - 1,
    0,
  );
  const gleamVersion = execOffline(resolve(gleam), ["--version"], cleanFixture, makeEnv(dataRoot, dataRoot)).trim();

  const raw = {
    repository: REPOSITORY,
    revision: REVISION,
    version: "5.8.0",
    model,
    effort: effort ?? "default",
    builtIns: BUILT_INS,
    repeat,
    taskCount: selectedTasks.length,
    toolCount,
    schemaBytes,
    generatedAt: new Date().toISOString(),
    platform: `${process.platform} ${process.arch}`,
    node: process.version,
    gleam: gleamVersion,
    modules: files.length,
    lines: totalLines,
    records,
  };

  const summary = summarizeBaseline(raw);
  writeFileSync(join(outDir, "baseline-results.json"), JSON.stringify(raw, null, 2) + "\n");
  writeFileSync(join(outDir, "baseline-summary.json"), JSON.stringify(summary, null, 2) + "\n");
  writeFileSync(join(outDir, "baseline-report.html"), renderBaselineHtml(summary));
  writeFileSync(join(outDir, "baseline-card.html"), renderSummaryCardHtml(summary));

  const b = summary.overall.baseline;
  const l = summary.overall.lsp;
  console.log("\n=== SUMMARY ===");
  console.log(`Solved:   baseline ${b.solved}/${b.sessions} -> lsp ${l.solved}/${l.sessions}`);
  console.log(`Cost:     $${b.totalCostUsd.toFixed(3)} -> $${l.totalCostUsd.toFixed(3)} (${summary.savings.costUsd.savedPercent?.toFixed(1)}% saved)`);
  console.log(`Time:     ${(b.totalWallMs / 1000).toFixed(1)}s -> ${(l.totalWallMs / 1000).toFixed(1)}s (${summary.savings.wallMs.savedPercent?.toFixed(1)}% saved)`);
  console.log(`Tokens:   ${b.totalInputTokens} -> ${l.totalInputTokens} (${summary.savings.inputTokens.savedPercent?.toFixed(1)}% saved)`);
  console.log(`Edits:    ${b.totalManualEdits} -> ${l.totalManualEdits} | Turns: ${b.totalTurns} -> ${l.totalTurns}`);
} finally {
  rmSync(dataRoot, { recursive: true, force: true });
}
