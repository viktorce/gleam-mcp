import assert from "node:assert/strict";
import test from "node:test";
import { summarize, renderReport } from "./report.mjs";

function record(arm, task, values = {}) {
  return {
    arm, task, type: task, title: task, phase: "probe", repetition: 1,
    outcome: "passed", wallMs: 25, setupMs: 10, lspCalls: 1, changedFiles: null, costUsd: null, turns: null, toolCalls: { lookup: 1 },
    ...values,
  };
}

const fixture = {
  repository: "https://github.com/lustre-labs/lustre", revision: "pinned",
  modules: 41, lines: 19_531, version: "5.8.0", repeat: 1,
  capabilities: { baseline: { version: "2.1.0" }, lsp: { version: "0.1.0" } },
  records: [
    record("baseline", "outline"), record("lsp", "outline"),
    record("baseline", "package", { outcome: "unsupported", wallMs: null }), record("lsp", "package"),
  ],
};

test("exclude asymmetric support from shared totals and preserve it in the task table", () => {
  const summary = summarize(fixture);
  assert.equal(summary.overall.baseline.sessions, 1);
  assert.equal(summary.overall.lsp.sessions, 1);
  assert.equal(summary.taskTypes[1].baseline.endings.unsupported, 1);
  const html = renderReport(summary);
  assert.match(html, /Serena vs Gleam MCP on Lustre/);
  assert.match(html, /Unsupported/);
  assert.doesNotMatch(html, /(?:NaN|Infinity)/);
});

test("keep agent cost and correctness separate from the direct probes", () => {
  const records = [
    record("baseline", "rename", { costUsd: 0.11, turns: 3, wallMs: 6000 }),
    record("lsp", "rename", { costUsd: 0.07, turns: 2, wallMs: 4000, outcome: "wrong-result" }),
  ];
  const summary = summarize(fixture, {
    records, model: "test-model", effort: "high", builtIns: ["Read"], budget: 0.5, timeoutMs: 10000, repeat: 1,
  });
  assert.equal(summary.overall.lsp.solved, 1);
  assert.equal(summary.agent.overall.lsp.solved, 0);
  assert.equal(summary.agent.overall.lsp.costUsd, 0.07);
  const html = renderReport(summary);
  assert.match(html, /Median cost per session/);
  assert.match(html, /Every agent session/);
});

test("reject missing and duplicate pairs", () => {
  assert.throws(() => summarize({ ...fixture, records: fixture.records.slice(1) }), /both arms/);
  assert.throws(() => summarize({ ...fixture, records: [...fixture.records, fixture.records[0]] }), /Invalid arm/);
});
