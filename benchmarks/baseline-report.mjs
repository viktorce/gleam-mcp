// Dark-theme baseline (no LSP) vs Gleam MCP benchmark summarizer and HTML generators.
// Statistical methodology and card layout adapted from elm-lsp-rust (benchmarks/lib/stats.mjs & docs/benchmark.png).

import { savedInterval, savedPercent, signTest } from "./stats.mjs";

const ARMS = [
  { id: "baseline", title: "Without language server", short: "Baseline" },
  { id: "lsp", title: "With Gleam MCP", short: "Gleam MCP" },
];

const ENDINGS = [
  { id: "passed", title: "Solved" },
  { id: "wrong-result", title: "Wrong result" },
  { id: "does-not-compile", title: "Does not compile" },
  { id: "time-limit", title: "Out of time" },
  { id: "budget-limit", title: "Out of budget" },
  { id: "error", title: "Session error" },
  { id: "server-failed", title: "Server did not start" },
];

const ENDING_TITLE = Object.fromEntries(ENDINGS.map(({ id, title }) => [id, title]));
const SAVED_FIELDS = ["wallMs", "costUsd", "inputTokens", "outputTokens", "apiMs"];

function median(values) {
  const sorted = values.filter((v) => v !== null && v !== undefined).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

const sum = (values) => values.reduce((acc, v) => acc + (v ?? 0), 0);
const totalTools = (record) => Object.values(record.toolCalls ?? {}).reduce((a, b) => a + b, 0);
const manualEdits = (record) => (record.toolCalls?.Edit ?? 0) + (record.toolCalls?.Write ?? 0);
const isSolved = (record) => record.outcome === "passed";
const escapeHtml = (text) =>
  String(text).replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);

function pairsOf(records) {
  const byRound = new Map(
    records.filter((r) => r.arm === "lsp").map((r) => [`${r.task} #${r.repetition}`, r]),
  );
  return records
    .filter((r) => r.arm === "baseline" && byRound.has(`${r.task} #${r.repetition}`))
    .map((baseline) => ({ task: baseline.task, baseline, lsp: byRound.get(`${baseline.task} #${baseline.repetition}`) }));
}

function measureArm(records) {
  return {
    sessions: records.length,
    solved: records.filter(isSolved).length,
    endings: Object.fromEntries(ENDINGS.map(({ id }) => [id, records.filter((r) => r.outcome === id).length])),
    wallMs: median(records.map((r) => r.wallMs)),
    totalWallMs: sum(records.map((r) => r.wallMs)),
    totalApiMs: sum(records.map((r) => r.apiMs)),
    costUsd: median(records.map((r) => r.costUsd)),
    totalCostUsd: sum(records.map((r) => r.costUsd)),
    turns: median(records.map((r) => r.turns)),
    totalTurns: sum(records.map((r) => r.turns)),
    toolCalls: median(records.map(totalTools)),
    totalToolCalls: sum(records.map(totalTools)),
    totalManualEdits: sum(records.map(manualEdits)),
    totalLspCalls: sum(records.map((r) => r.lspCalls)),
    totalInputTokens: sum(records.map((r) => r.inputTokens)),
    totalOutputTokens: sum(records.map((r) => r.outputTokens)),
  };
}

function computeSavings(records, withInterval) {
  const pairs = pairsOf(records);
  const perField = {};
  for (const field of SAVED_FIELDS) {
    const counted = pairs.filter((p) => p.baseline[field] != null && p.lsp[field] != null);
    const baseline = sum(counted.map((p) => p.baseline[field]));
    const lsp = sum(counted.map((p) => p.lsp[field]));
    const entry = {
      pairs: counted.length,
      baseline,
      lsp,
      savedPercent: savedPercent(baseline, lsp),
    };
    if (withInterval) {
      const taskIds = [...new Set(counted.map((p) => p.task))].sort();
      const byTask = taskIds.map((id) => {
        const subset = counted.filter((p) => p.task === id);
        return [sum(subset.map((p) => p.baseline[field])), sum(subset.map((p) => p.lsp[field]))];
      });
      entry.tasks = taskIds.length;
      entry.interval = savedInterval(byTask);
    }
    perField[field] = entry;
  }

  const taskIds = [...new Set(pairs.map((p) => p.task))].sort();
  const solvedPairs = taskIds.map((id) => {
    const subset = pairs.filter((p) => p.task === id);
    return [subset.filter((p) => isSolved(p.baseline)).length, subset.filter((p) => isSolved(p.lsp)).length];
  });
  const sign = signTest(solvedPairs);
  return {
    pairs: pairs.length,
    ...perField,
    solved: {
      both: pairs.filter((p) => isSolved(p.baseline) && isSolved(p.lsp)).length,
      baselineOnly: pairs.filter((p) => isSolved(p.baseline) && !isSolved(p.lsp)).length,
      lspOnly: pairs.filter((p) => !isSolved(p.baseline) && isSolved(p.lsp)).length,
      neither: pairs.filter((p) => !isSolved(p.baseline) && !isSolved(p.lsp)).length,
      tasks: { baselineMore: sign.firstMore, lspMore: sign.secondMore, tied: sign.tied },
      signP: sign.signP,
    },
  };
}

export function summarizeBaseline(raw) {
  const { records, ...meta } = raw;
  const byArm = (subset) =>
    Object.fromEntries(ARMS.map(({ id }) => [id, measureArm(subset.filter((r) => r.arm === id))]));

  const typeMap = new Map();
  for (const r of records) {
    if (!typeMap.has(r.type)) typeMap.set(r.type, r.typeTitle ?? r.type);
  }
  const taskTypes = Array.from(typeMap, ([id, title]) => {
    const subset = records.filter((r) => r.type === id);
    return {
      id,
      title,
      ...byArm(subset),
      savings: computeSavings(subset, false),
    };
  });

  return {
    ...meta,
    arms: ARMS,
    overall: byArm(records),
    savings: computeSavings(records, true),
    taskTypes,
    runs: records.map(({ detail, ...rest }) => rest),
  };
}

const fmtSec = (ms) => `${Math.round(ms / 1000).toLocaleString("en-US")}s`;
const fmtSec1 = (ms) => `${(ms / 1000).toFixed(1)}s`;
const fmtUsd = (v) => `$${v.toFixed(v < 1 ? 2 : 3).replace(/(\.\d\d)0$/, "$1")}`;
const fmtUsd3 = (v) => `$${v.toFixed(3)}`;
const fmtUsd2 = (v) => `$${v.toFixed(2)}`;
const fmtTok = (n) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : `${Math.round(n / 1000)}k`);
const fmtDelta = (pct) => {
  if (pct === null || pct === undefined) return "n/a";
  const rounded = Math.round(pct * 10) / 10;
  if (rounded > 0) return `-${rounded.toFixed(1)}%`;
  if (rounded < 0) return `+${Math.abs(rounded).toFixed(1)}%`;
  return "0.0%";
};
const fmtDeltaInt = (pct) => {
  if (pct === null || pct === undefined) return "n/a";
  const rounded = Math.round(pct);
  if (rounded > 0) return `-${rounded}%`;
  if (rounded < 0) return `+${Math.abs(rounded)}%`;
  return "0%";
};
const fmtCi = (interval) => {
  if (!Array.isArray(interval)) return "";
  const [lo, hi] = interval;
  // Saved% positive means reduction (negative delta). Order from larger reduction to smaller.
  return `95% CI [${(-hi).toFixed(1)}%, ${(-lo).toFixed(1)}%]`;
};

/**
 * Compact dark-theme GitHub card matching elm-lsp-rust/docs/benchmark.png.
 */
export function renderSummaryCardHtml(summary) {
  const b = summary.overall.baseline;
  const l = summary.overall.lsp;
  const sav = summary.savings;
  const solvedRate = l.sessions > 0 ? ((100 * l.solved) / l.sessions).toFixed(1) : "0.0";
  const bFailures = b.sessions - b.solved;
  const lFailures = l.sessions - l.solved;
  const failLine =
    bFailures > 0
      ? `${fmtDelta(savedPercent(bFailures, lFailures))} failures`
      : b.solved === l.solved
        ? "0 failures in both arms"
        : `${lFailures} failure${lFailures === 1 ? "" : "s"}`;

  const editDelta =
    b.totalManualEdits > 0
      ? Math.round(savedPercent(b.totalManualEdits, l.totalManualEdits))
      : 0;
  const editDeltaText = editDelta >= 0 ? `-${editDelta}%` : `+${Math.abs(editDelta)}%`;
  const turnDelta = b.totalTurns > 0 ? Math.round(savedPercent(b.totalTurns, l.totalTurns)) : 0;
  const turnDeltaText = turnDelta >= 0 ? `-${turnDelta}%` : `+${Math.abs(turnDelta)}%`;

  const maxCost = Math.max(
    ...summary.taskTypes.flatMap((t) => [t.baseline.totalCostUsd, t.lsp.totalCostUsd]),
    0.01,
  );
  const maxTime = Math.max(
    ...summary.taskTypes.flatMap((t) => [t.baseline.totalWallMs, t.lsp.totalWallMs]),
    1000,
  );

  const costRows = summary.taskTypes
    .map((t) => {
      const bPct = Math.max(2, (100 * t.baseline.totalCostUsd) / maxCost);
      const lPct = Math.max(2, (100 * t.lsp.totalCostUsd) / maxCost);
      const d = fmtDeltaInt(t.savings.costUsd.savedPercent);
      const dCls = (t.savings.costUsd.savedPercent ?? 0) >= 0 ? "good" : "bad";
      return `<div class="row">
        <div class="lbl">${escapeHtml(t.id)}</div>
        <div class="bars">
          <div class="track"><div class="fill base" style="width:${bPct.toFixed(1)}%"></div></div>
          <div class="track"><div class="fill cost" style="width:${lPct.toFixed(1)}%"></div></div>
        </div>
        <div class="stat">
          <div class="pair">${fmtUsd3(t.baseline.totalCostUsd)} -&gt; ${fmtUsd3(t.lsp.totalCostUsd)}</div>
          <div class="delta ${dCls}">${d}</div>
        </div>
      </div>`;
    })
    .join("");

  const timeRows = summary.taskTypes
    .map((t) => {
      const bPct = Math.max(2, (100 * t.baseline.totalWallMs) / maxTime);
      const lPct = Math.max(2, (100 * t.lsp.totalWallMs) / maxTime);
      const d = fmtDeltaInt(t.savings.wallMs.savedPercent);
      const dCls = (t.savings.wallMs.savedPercent ?? 0) >= 0 ? "good" : "bad";
      return `<div class="row">
        <div class="lbl">${escapeHtml(t.id)}</div>
        <div class="bars">
          <div class="track"><div class="fill base" style="width:${bPct.toFixed(1)}%"></div></div>
          <div class="track"><div class="fill time" style="width:${lPct.toFixed(1)}%"></div></div>
        </div>
        <div class="stat">
          <div class="pair">${fmtSec(t.baseline.totalWallMs)} -&gt; ${fmtSec(t.lsp.totalWallMs)}</div>
          <div class="delta ${dCls}">${d}</div>
        </div>
      </div>`;
    })
    .join("");

  const apiSaved = fmtDelta(sav.apiMs?.savedPercent);
  const schemaTok = Math.round((summary.schemaBytes ?? 0) / 4);
  const prev14Bytes = 12384;
  const schemaReduction =
    summary.schemaBytes && summary.schemaBytes < prev14Bytes
      ? ` &middot; -${((100 * (prev14Bytes - summary.schemaBytes)) / prev14Bytes).toFixed(1)}% vs 14 tools`
      : "";
  const schemaInfo = summary.schemaBytes
    ? `Upfront MCP context: ${summary.toolCount} tools &middot; ${summary.schemaBytes.toLocaleString("en-US")} B (~${schemaTok.toLocaleString("en-US")} tok)${schemaReduction}`
    : `${summary.toolCount} MCP tools`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>gleam-mcp Baseline vs Gleam MCP</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    background: #0d1117;
    color: #e6edf3;
    font-family: ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, monospace;
    padding: 34px 38px 28px;
    width: 1280px;
  }
  .header {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    margin-bottom: 24px;
  }
  .title {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    font-size: 28px;
    font-weight: 700;
    letter-spacing: -0.02em;
    color: #f0f6fc;
  }
  .title .accent { color: #58a6ff; }
  .meta {
    font-size: 14px;
    color: #8b949e;
  }
  .kpis {
    display: grid;
    grid-template-columns: repeat(5, 1fr);
    gap: 14px;
    margin-bottom: 22px;
  }
  .kpi {
    background: #161b22;
    border: 1px solid #30363d;
    border-radius: 12px;
    padding: 18px 20px;
  }
  .kpi-label {
    font-size: 12px;
    color: #8b949e;
    letter-spacing: 0.04em;
    margin-bottom: 8px;
  }
  .kpi-val {
    font-size: 32px;
    font-weight: 700;
    color: #3fb950;
    line-height: 1.1;
    margin-bottom: 10px;
  }
  .kpi-val.neutral { color: #58a6ff; }
  .kpi-val.warn { color: #f85149; }
  .kpi-sub {
    font-size: 13px;
    color: #c9d1d9;
    margin-bottom: 3px;
  }
  .kpi-ci {
    font-size: 12px;
    color: #8b949e;
  }
  .charts {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 18px;
    margin-bottom: 20px;
  }
  .panel {
    background: #161b22;
    border: 1px solid #30363d;
    border-radius: 12px;
    padding: 20px 22px;
  }
  .panel-head {
    display: flex;
    justify-content: space-between;
    align-items: center;
    margin-bottom: 18px;
  }
  .panel-title {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    font-size: 15px;
    font-weight: 600;
    color: #f0f6fc;
  }
  .legend {
    display: flex;
    gap: 14px;
    font-size: 12px;
    color: #8b949e;
  }
  .legend span { display: inline-flex; align-items: center; gap: 6px; }
  .dot { width: 10px; height: 10px; border-radius: 3px; display: inline-block; }
  .dot.base { background: #6e7681; }
  .dot.cost { background: #3fb950; }
  .dot.time { background: #58a6ff; }
  .row {
    display: grid;
    grid-template-columns: 152px 1fr 134px;
    align-items: center;
    gap: 14px;
    margin-bottom: 15px;
  }
  .row:last-child { margin-bottom: 2px; }
  .lbl {
    font-size: 13px;
    color: #c9d1d9;
    white-space: nowrap;
  }
  .bars {
    display: flex;
    flex-direction: column;
    gap: 5px;
  }
  .track {
    height: 11px;
    background: #21262d;
    border-radius: 5px;
    overflow: hidden;
  }
  .fill {
    height: 100%;
    border-radius: 5px;
  }
  .fill.base { background: #6e7681; }
  .fill.cost { background: #3fb950; }
  .fill.time { background: #58a6ff; }
  .stat {
    text-align: right;
    line-height: 1.25;
  }
  .stat .pair {
    font-size: 12.5px;
    color: #8b949e;
    white-space: nowrap;
  }
  .stat .delta {
    font-size: 13px;
    font-weight: 600;
  }
  .stat .delta.good { color: #3fb950; }
  .stat .delta.bad { color: #f85149; }
  .footer {
    display: flex;
    justify-content: space-between;
    font-size: 13px;
    color: #8b949e;
    padding: 0 2px;
  }
</style>
</head>
<body>
  <div class="header">
    <div class="title">gleam-mcp <span class="accent">Baseline vs LSP</span></div>
    <div class="meta">${escapeHtml(summary.model)} &middot; ${summary.taskCount} tasks x ${summary.repeat} repeats (${b.sessions} sessions/arm) &middot; Lustre ${escapeHtml(summary.version)}</div>
  </div>
  <div class="kpis">
    <div class="kpi">
      <div class="kpi-label">SOLVED RATE</div>
      <div class="kpi-val">${solvedRate}%</div>
      <div class="kpi-sub">${b.solved}/${b.sessions} -&gt; ${l.solved}/${l.sessions}</div>
      <div class="kpi-ci">${escapeHtml(failLine)}</div>
    </div>
    <div class="kpi">
      <div class="kpi-label">TOTAL COST</div>
      <div class="kpi-val ${(sav.costUsd.savedPercent ?? 0) < 0 ? "warn" : ""}">${fmtDelta(sav.costUsd.savedPercent)}</div>
      <div class="kpi-sub">${fmtUsd3(b.totalCostUsd)} -&gt; ${fmtUsd3(l.totalCostUsd)}</div>
      <div class="kpi-ci">${escapeHtml(fmtCi(sav.costUsd.interval))}</div>
    </div>
    <div class="kpi">
      <div class="kpi-label">AGENT TIME (DUR)</div>
      <div class="kpi-val ${(sav.wallMs.savedPercent ?? 0) < 0 ? "warn" : ""}">${fmtDelta(sav.wallMs.savedPercent)}</div>
      <div class="kpi-sub">${fmtSec(b.totalWallMs)} -&gt; ${fmtSec(l.totalWallMs)}</div>
      <div class="kpi-ci">${escapeHtml(fmtCi(sav.wallMs.interval))}</div>
    </div>
    <div class="kpi">
      <div class="kpi-label">INPUT TOKENS</div>
      <div class="kpi-val ${(sav.inputTokens.savedPercent ?? 0) < 0 ? "warn" : ""}">${fmtDelta(sav.inputTokens.savedPercent)}</div>
      <div class="kpi-sub">${fmtTok(b.totalInputTokens)} -&gt; ${fmtTok(l.totalInputTokens)}</div>
      <div class="kpi-ci">${escapeHtml(fmtCi(sav.inputTokens.interval))}</div>
    </div>
    <div class="kpi">
      <div class="kpi-label">MANUAL EDITS</div>
      <div class="kpi-val ${editDelta < 0 ? "warn" : ""}">${editDeltaText}</div>
      <div class="kpi-sub">${b.totalManualEdits.toLocaleString("en-US")} -&gt; ${l.totalManualEdits.toLocaleString("en-US")} Edits</div>
      <div class="kpi-ci">${b.totalTurns.toLocaleString("en-US")} -&gt; ${l.totalTurns.toLocaleString("en-US")} turns (${turnDeltaText})</div>
    </div>
  </div>
  <div class="charts">
    <div class="panel">
      <div class="panel-head">
        <div class="panel-title">Total Cost by Refactoring Type (USD)</div>
        <div class="legend">
          <span><i class="dot base"></i>Baseline</span>
          <span><i class="dot cost"></i>Gleam MCP</span>
        </div>
      </div>
      ${costRows}
    </div>
    <div class="panel">
      <div class="panel-head">
        <div class="panel-title">Agent Time by Refactoring Type (duration_ms)</div>
        <div class="legend">
          <span><i class="dot base"></i>Baseline</span>
          <span><i class="dot time"></i>Gleam MCP</span>
        </div>
      </div>
      ${timeRows}
    </div>
  </div>
  <div class="footer">
    <div>${schemaInfo}</div>
    <div>API time: ${fmtSec(b.totalApiMs)} -&gt; ${fmtSec(l.totalApiMs)} (${apiSaved}) &middot; Median session: ${fmtSec1(b.wallMs)} -&gt; ${fmtSec1(l.wallMs)}</div>
  </div>
</body>
</html>
`;
}

/**
 * Full dark-theme standalone HTML report with summary cards, per-type charts, outcomes, and every session.
 */
export function renderBaselineHtml(summary) {
  const b = summary.overall.baseline;
  const l = summary.overall.lsp;
  const sav = summary.savings;
  const cardBody = renderSummaryCardHtml(summary)
    .replace(/^[\s\S]*<body>/, "")
    .replace(/<\/body>[\s\S]*$/, "");
  const cardStyle = renderSummaryCardHtml(summary).match(/<style>([\s\S]*?)<\/style>/)?.[1] ?? "";

  const endingHead = ENDINGS.map(({ title }) => `<th class="num">${escapeHtml(title)}</th>`).join("");
  const endingRows = ARMS.map((arm) => {
    const g = summary.overall[arm.id];
    return `<tr><td><i class="dot ${arm.id === "baseline" ? "base" : "cost"}"></i> ${escapeHtml(arm.title)}</td>` +
      ENDINGS.map(({ id }) => `<td class="num">${g.endings[id]}</td>`).join("") + `</tr>`;
  }).join("");

  const typeRows = summary.taskTypes
    .map((t) => {
      return `<tr>
        <td>${escapeHtml(t.id)}</td>
        <td class="num">${t.baseline.solved}/${t.baseline.sessions}</td>
        <td class="num">${t.lsp.solved}/${t.lsp.sessions}</td>
        <td class="num">${fmtUsd3(t.baseline.totalCostUsd)} -&gt; ${fmtUsd3(t.lsp.totalCostUsd)}</td>
        <td class="num">${fmtDelta(t.savings.costUsd.savedPercent)}</td>
        <td class="num">${fmtSec(t.baseline.totalWallMs)} -&gt; ${fmtSec(t.lsp.totalWallMs)}</td>
        <td class="num">${fmtDelta(t.savings.wallMs.savedPercent)}</td>
        <td class="num">${t.baseline.totalManualEdits} -&gt; ${t.lsp.totalManualEdits}</td>
      </tr>`;
    })
    .join("");

  const sessionRows = summary.runs
    .map((r) => {
      const tools = totalTools(r);
      const edits = manualEdits(r);
      return `<tr>
        <td>${escapeHtml(r.task)}</td>
        <td class="num">${r.repetition}</td>
        <td><i class="dot ${r.arm === "baseline" ? "base" : "cost"}"></i> ${escapeHtml(r.arm === "baseline" ? "Baseline" : "Gleam MCP")}</td>
        <td>${escapeHtml(ENDING_TITLE[r.outcome] ?? r.outcome)}</td>
        <td class="num">${fmtSec1(r.wallMs)}</td>
        <td class="num">${fmtUsd(r.costUsd ?? 0)}</td>
        <td class="num">${r.turns ?? 0}</td>
        <td class="num">${tools}</td>
        <td class="num">${edits}</td>
        <td class="num">${r.lspCalls ?? 0}</td>
        <td class="num">${fmtTok(r.inputTokens ?? 0)}</td>
      </tr>`;
    })
    .join("");

  return `<!doctype html>
<html lang="en" data-theme="dark">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>gleam-mcp Baseline vs LSP on Lustre</title>
<style>
${cardStyle}
body { width: auto; max-width: 1280px; margin: 0 auto; padding: 34px 24px 48px; }
.section { margin-top: 22px; background: #161b22; border: 1px solid #30363d; border-radius: 12px; padding: 20px 22px; overflow-x: auto; }
.section h2 { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; font-size: 16px; color: #f0f6fc; margin-bottom: 12px; }
table { width: 100%; border-collapse: collapse; font-size: 13px; }
th, td { padding: 7px 10px; border-bottom: 1px solid #21262d; text-align: left; white-space: nowrap; }
th { color: #8b949e; font-weight: 500; }
td.num, th.num { text-align: right; }
tr:last-child td { border-bottom: 0; }
.note { margin-top: 18px; color: #8b949e; font-size: 12.5px; line-height: 1.5; }
a { color: #58a6ff; }
</style>
</head>
<body>
${cardBody}
<div class="section">
  <h2>By refactoring type</h2>
  <table>
    <thead><tr><th>Type</th><th class="num">Baseline solved</th><th class="num">LSP solved</th><th class="num">Total cost</th><th class="num">Cost delta</th><th class="num">Total time</th><th class="num">Time delta</th><th class="num">Manual edits</th></tr></thead>
    <tbody>${typeRows}</tbody>
  </table>
</div>
<div class="section">
  <h2>Session outcomes</h2>
  <table>
    <thead><tr><th>Arm</th>${endingHead}</tr></thead>
    <tbody>${endingRows}</tbody>
  </table>
</div>
<div class="section">
  <h2>Every recorded session (${summary.runs.length})</h2>
  <table>
    <thead><tr><th>Task</th><th class="num">Rep</th><th>Arm</th><th>Outcome</th><th class="num">Time</th><th class="num">Cost</th><th class="num">Turns</th><th class="num">Tools</th><th class="num">Edits</th><th class="num">MCP</th><th class="num">Input tok</th></tr></thead>
    <tbody>${sessionRows}</tbody>
  </table>
</div>
<p class="note">Paired benchmark on <a href="${escapeHtml(summary.repository)}/tree/${escapeHtml(summary.revision)}">Lustre ${escapeHtml(summary.version)}</a> (${summary.modules} modules, ${summary.lines.toLocaleString("en-US")} lines) with ${escapeHtml(summary.gleam)}, ${escapeHtml(summary.model)}, and built-in tools ${escapeHtml(summary.builtIns.join(", "))} in both arms. Only the LSP arm receives gleam-mcp. Each session runs in an isolated fresh copy of Lustre with network access disabled on the MCP server. A session passes when its edits match the target refactoring cleanly and Lustre compiles offline for both Erlang and JavaScript. Bootstrap 95% confidence intervals use 4,000 task-level draws. <a href="baseline-summary.json">Summary JSON</a></p>
</body>
</html>
`;
}
