import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { BUILT_INS, BUDGET, EFFORT, MODEL, runAgent, TIMEOUT_MS } from "./agent.mjs";
import { git, REPOSITORY, REVISION, verifyRename, workload } from "./lustre.mjs";
import { renderReport, summarize } from "./report.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const { values } = parseArgs({
  options: {
    fixture: { type: "string" }, serena: { type: "string" }, gleam: { type: "string" },
    scratch: { type: "string" }, sandbox: { type: "string" },
    claude: { type: "string" },
    only: { type: "string" },
    repeat: { type: "string", default: "5" },
    out: { type: "string", default: join(root, "reports", "lustre") },
  },
});
const { fixture, serena, gleam, scratch, sandbox, claude } = values;
const agentTools = {
  baseline: [
    "find_symbol", "get_symbols_overview", "find_referencing_symbols", "find_declaration",
    "find_implementations", "get_diagnostics_for_file", "rename_symbol",
  ],
  lsp: [
    "gleam_apply_code_action", "gleam_code_actions", "gleam_definition", "gleam_diagnostics",
    "gleam_format", "gleam_hover", "gleam_package_search", "gleam_packages", "gleam_references",
    "gleam_rename", "gleam_server_info", "gleam_symbols", "gleam_type_definition", "gleam_workspace_symbols",
  ],
};
const repeat = Number(values.repeat);
if (!(fixture && serena && gleam && scratch && sandbox && Number.isSafeInteger(repeat) && repeat > 0)) {
  throw new Error("Provide --fixture, --serena, --gleam, --scratch, --sandbox and a positive --repeat.");
}
const proof = workload(realpathSync(fixture));
const tasks = (claude ? proof.renames : [null, ...proof.renames])
  .filter((task) => !values.only || values.only === (task?.id ?? "navigation"));
if (!tasks.length) throw new Error(`Unknown task: ${values.only}`);
const dataRoot = mkdtempSync(join(realpathSync(scratch), "paired-"));
const out = resolve(values.out);
if (!git(root, "check-ignore", out).trim()) throw new Error("The report directory must be ignored by Git.");
mkdirSync(out, { recursive: true });

function environment(directory, home) {
  return {
    PATH: [dirname(resolve(gleam)), dirname(process.execPath), "/opt/homebrew/bin", "/usr/bin", "/bin"].join(":"),
    HOME: home, TMPDIR: join(directory, "tmp"), XDG_CACHE_HOME: join(home, "cache"),
    SERENA_HOME: join(home, "serena"), PYTHONDONTWRITEBYTECODE: "1",
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
  };
}

function offline(command, args) {
  return ["/usr/bin/sandbox-exec", ["-f", resolve(sandbox), command, ...args]];
}

function execute(command, args, directory, env) {
  const [executable, parameters] = offline(command, args);
  return execFileSync(executable, parameters, {
    cwd: directory, env, encoding: "utf8", timeout: 90_000, stdio: ["ignore", "pipe", "pipe"],
  });
}

function prepare(directory) {
  const project = join(directory, "lustre");
  const home = join(directory, "home");
  cpSync(realpathSync(fixture), project, { recursive: true, verbatimSymlinks: true });
  mkdirSync(join(directory, "tmp"));
  mkdirSync(join(home, "serena"), { recursive: true });
  writeFileSync(join(home, "serena", "serena_config.yml"), JSON.stringify({
    projects: [project], trusted_project_path_patterns: [project],
    default_modes: ["no-onboarding", "no-memories"],
    language_backend: "LSP", web_dashboard: false, gui_log_window: false,
  }));
  mkdirSync(join(project, ".serena"));
  writeFileSync(join(project, ".serena", "project.yml"), JSON.stringify({
    project_name: "lustre", language_servers: ["gleam"], read_only: false,
    ignore_all_files_in_gitignore: true,
  }));
  if (claude) writeFileSync(join(directory, "context.yml"), JSON.stringify({
    description: "Gleam benchmark. Navigate and rename symbols in the current checkout.",
    prompt: "Use these tools to navigate and rename symbols in the current Gleam checkout.",
    single_project: true, fixed_tools: agentTools.baseline,
  }));
  // Serena's own config is benchmark setup. Keep it out of the rename verdict.
  writeFileSync(join(project, ".git", "info", "exclude"), "\n.serena/\n", { flag: "a" });
  return { project, env: environment(directory, home) };
}

function launch(arm, project) {
  if (arm === "lsp") return offline(process.execPath, [
    join(root, "dist", "index.js"), "--gleam-bin", resolve(gleam), "--project", project,
  ]);
  return offline(resolve(serena), [
    "start-mcp-server", "--project", project, "--context", claude ? join(dirname(project), "context.yml") : "desktop-app",
    "--mode", "no-onboarding", "--mode", "no-memories",
    "--language-backend", "LSP", "--agent-interface", "tools",
    "--enable-web-dashboard", "False", "--open-web-dashboard", "False",
    "--log-level", "WARNING",
  ]);
}

function serverCommand(arm, project, env) {
  const [command, args] = launch(arm, project);
  return {
    command: "/usr/bin/env",
    args: ["-i", ...Object.entries(env).map(([key, value]) => `${key}=${value}`), command, ...args],
  };
}

function decode(result) {
  const strings = result.content?.filter((block) => block.type === "text").map((block) => block.text) ?? [];
  if (result.isError) throw new Error(strings.join("\n"));
  const structured = result.structuredContent;
  if (structured && typeof structured.result !== "string") return structured;
  const value = structured?.result ?? (strings.length === 1 ? strings[0] : strings);
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

const arms = ["baseline", "lsp"];
const records = [];
const capabilities = Object.fromEntries(arms.map((arm) => [arm, null]));

function gradeRename(project, env, task) {
  const verification = verifyRename(project, task.expected);
  try {
    for (const target of ["erlang", "javascript"]) execute(resolve(gleam), ["check", "--target", target], project, env);
    return { ...verification, outcome: verification.exact ? "passed" : "wrong-result" };
  } catch (error) {
    return {
      ...verification, outcome: "does-not-compile",
      detail: String(error.stderr ?? error.message).split("\n").slice(-22).join("\n"),
    };
  }
}

async function agentSession(arm, repetition, task) {
  const directory = mkdtempSync(join(dataRoot, "session-"));
  try {
    const { project, env } = prepare(directory);
    const result = await runAgent({
      executable: resolve(claude), cwd: project, prompt: task.prompt,
      server: serverCommand(arm, project, env), serverTools: agentTools[arm],
      // Only Claude Code uses its existing account. Its restricted built-ins
      // are bound to the checkout. The MCP processes get the offline sandbox.
      env: {
        PATH: env.PATH, TMPDIR: env.TMPDIR, HOME: process.env.HOME,
        USER: process.env.USER, LOGNAME: process.env.LOGNAME,
        DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", ENABLE_TOOL_SEARCH: "false",
      },
    });
    const grade = result.failure ? { ...verifyRename(project, task.expected), outcome: result.failure } : gradeRename(project, env, task);
    const record = { ...result, ...grade, task: task.id, type: task.id, title: task.title, arm, repetition };
    records.push(record);
    console.log(`${repetition} ${arm} ${task.id} ${record.outcome} ${record.wallMs.toFixed(0)} ms ${record.lspCalls} MCP calls`);
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
}

async function session(arm, repetition, task) {
  const directory = mkdtempSync(join(dataRoot, "session-"));
  const { project, env } = prepare(directory);
  // The SDK inherits some defaults even when env is explicit. Scrub everything again at exec.
  const transport = new StdioClientTransport({
    ...serverCommand(arm, project, env),
    cwd: project,
    stderr: "pipe",
  });
  const client = new Client({ name: "lustre-benchmark", version: "1.0.0" });
  let stderr = "";
  transport.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-8_000); });
  const started = performance.now();
  try {
    await client.connect(transport, { timeout: 45_000 });
    const { tools } = await client.listTools(undefined, { timeout: 45_000 });
    const readyMs = performance.now() - started;
    const toolNames = new Set(tools.map(({ name }) => name));
    capabilities[arm] ??= { ...client.getServerVersion(), tools: [...toolNames].sort() };
    const probes = task ? [task] : proof.lookup;
    for (const probe of probes) {
      const requested = probe.calls[arm];
      const record = {
        task: probe.id, type: probe.id, title: probe.title, codebase: "Lustre",
        arm, repetition, phase: task ? "refactor" : "probe", outcome: "unsupported",
        setupMs: readyMs, wallMs: null, costUsd: null, turns: null, changedFiles: null,
        apiRetries: null, toolCalls: {}, lspCalls: 0, tool: requested?.name ?? null,
      };
      records.push(record);
      if (!requested || !toolNames.has(requested.name)) continue;
      record.toolCalls[requested.name] = 1;
      record.lspCalls = 1;
      const before = performance.now();
      try {
        const result = await client.callTool({ name: requested.name, arguments: requested.args }, undefined, { timeout: 45_000 });
        record.wallMs = performance.now() - before;
        record.payloadBytes = Buffer.byteLength(JSON.stringify(result), "utf8");
        const data = decode(result);
        record.response = data;
        if (probe.expected) {
          Object.assign(record, gradeRename(project, env, probe));
        } else if (probe.measure) {
          record.referenceSites = probe.measure(data, arm);
          const { expected, found, correct } = record.referenceSites;
          record.outcome = expected === found && found === correct ? "passed" : "wrong-result";
        } else {
          record.outcome = probe.judge(data, arm) ? "passed" : "wrong-result";
        }
        if (record.outcome === "passed") delete record.response;
      } catch (error) {
        record.wallMs ??= performance.now() - before;
        record.outcome = "error";
        record.detail = error.message;
      }
      console.log(`${repetition} ${arm} ${probe.id} ${record.outcome} ${record.wallMs?.toFixed(1) ?? "-"} ms`);
    }
  } catch (error) {
    throw new Error(`${arm} failed MCP preflight: ${error.message}\n${stderr}`);
  } finally {
    await client.close().catch(() => {});
    rmSync(directory, { force: true, recursive: true });
  }
}

try {
  // Reverse arm order on alternate pairs. Each refactoring starts a fresh server and checkout.
  for (const [index, task] of tasks.entries()) {
    for (let repetition = 1; repetition <= repeat; repetition++) {
      for (const arm of (index + repetition) % 2 === 1 ? arms : [...arms].reverse()) {
        if (claude) await agentSession(arm, repetition, task);
        else await session(arm, repetition, task);
      }
    }
  }
  const result = {
    repository: REPOSITORY, revision: REVISION, version: "5.8.0", repeat,
    generatedAt: new Date().toISOString(),
    platform: `${process.platform} ${process.arch}`, node: process.version,
    gleam: execute(resolve(gleam), ["--version"], fixture, environment(dataRoot, dataRoot)).trim(),
    modules: proof.modules, lines: proof.lines, capabilities, records,
  };
  if (claude) {
    const agent = { model: MODEL, effort: EFFORT, budget: BUDGET, timeoutMs: TIMEOUT_MS, builtIns: BUILT_INS, ...result };
    writeFileSync(join(out, "agent-results.json"), JSON.stringify(agent, null, 2) + "\n");
  } else {
    const summary = summarize(result);
    writeFileSync(join(out, "results.json"), JSON.stringify(result, null, 2) + "\n");
    writeFileSync(join(out, "summary.json"), JSON.stringify(summary, null, 2) + "\n");
    writeFileSync(join(out, "report.html"), renderReport(summary));
  }
} finally {
  rmSync(dataRoot, { force: true, recursive: true });
}
