import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { summarize, renderReport } from "./report.mjs";

const directory = process.argv[2] ?? "reports/lustre";
const read = (name) => JSON.parse(readFileSync(join(directory, name), "utf8"));
let summary;
if (existsSync(join(directory, "results.json"))) {
  const direct = read("results.json");
  const agents = existsSync(join(directory, "agent-results.json")) ? read("agent-results.json") : undefined;
  if (agents && ["revision", "gleam", "node", "platform"].some((key) => direct[key] !== agents[key])) {
    throw new Error("The direct and agent measurements must use the same fixture and toolchain.");
  }
  summary = summarize(direct, agents);
  writeFileSync(join(directory, "summary.json"), JSON.stringify(summary, null, 2) + "\n");
} else {
  summary = read("summary.json");
}
writeFileSync(join(directory, "report.html"), renderReport(summary));
