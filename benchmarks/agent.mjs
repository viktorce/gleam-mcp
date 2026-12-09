import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

export const BUILT_INS = ["Read", "Edit", "Write", "Grep", "Glob"];
export const MODEL = "claude-opus-5-5";
export const EFFORT = "high";
export const BUDGET = 0.50;
export const TIMEOUT_MS = 150_000;

export async function runAgent({ executable, cwd, prompt, server, serverTools, env }) {
  const prefix = "mcp__benchmark__";
  const allowed = [...BUILT_INS, ...serverTools.map((name) => prefix + name)];
  const args = [
    "--restricted", "--print", prompt, "--model", MODEL, "--effort", EFFORT,
    "--output-format", "stream-json", "--verbose", "--no-session-persistence",
    "--setting-sources", "", "--strict-mcp-config",
    "--mcp-config", JSON.stringify({ mcpServers: { benchmark: server } }),
    "--tools", BUILT_INS.join(","), "--allowedTools", ...allowed,
    "--permission-mode", "acceptEdits", "--max-budget-usd", String(BUDGET),
  ];
  const started = performance.now();
  const child = spawn(executable, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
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
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  };
  child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-4000); });
  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      return;
    }
    if (event.type === "system" && event.subtype === "init") {
      init = event;
      const foreign = event.tools?.filter((name) => !allowed.includes(name));
      const servers = event.mcp_servers ?? [];
      if (event.model !== MODEL || foreign?.length || servers.length !== 1 || servers[0].name !== "benchmark" ||
          Object.keys(event.memory_paths ?? {}).length || event.plugins?.some(({ path }) => path !== "builtin")) {
        invalid = "Unexpected model, tools, memory, or plugins in agent session";
        stop("SIGTERM");
      }
    } else if (event.type === "assistant" && !event.is_api_error_message && event.message?.model !== "<synthetic>") {
      for (const block of event.message?.content ?? []) {
        if (block.type === "tool_use") toolCalls[block.name] = (toolCalls[block.name] ?? 0) + 1;
      }
    } else if (event.type === "system" && event.subtype === "api_retry") {
      apiRetries++;
    } else if (event.type === "result") {
      result = event;
    }
  });
  const timer = setTimeout(() => {
    timedOut = true;
    stop("SIGINT");
    killTimer = setTimeout(() => stop("SIGKILL"), 5000);
  }, TIMEOUT_MS);
  try {
    await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
  } finally {
    clearTimeout(timer);
    clearTimeout(killTimer);
    lines.close();
  }
  if (invalid) throw new Error(invalid);
  const usage = result?.usage ?? {};
  const lspCalls = Object.entries(toolCalls)
    .filter(([name]) => name.startsWith(prefix)).reduce((sum, [, count]) => sum + count, 0);
  const failedServer = !init?.mcp_servers?.some(({ name, status }) => name === "benchmark" && status === "connected");
  let failure = null;
  if (timedOut) failure = "time-limit";
  else if (result?.subtype === "error_max_budget_usd") failure = "budget-limit";
  else if (failedServer) failure = "server-failed";
  else if (result?.subtype !== "success" || result.is_error) failure = "error";
  return {
    failure, detail: failure ? result?.result ?? stderr : undefined,
    agentVersion: init?.claude_code_version ?? null, model: init?.model ?? null,
    wallMs: performance.now() - started, costUsd: result?.total_cost_usd ?? null,
    turns: result?.num_turns ?? null, apiRetries, toolCalls, lspCalls,
    inputTokens: (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0),
    outputTokens: usage.output_tokens ?? 0,
  };
}
