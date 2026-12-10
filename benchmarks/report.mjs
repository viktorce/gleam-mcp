// Adapted from elm-lsp-rust benchmarks/lib/report.mjs at fffa0ae55e4f452618036efdd2007bf71d97d6f3.
// Copyright (c) 2026 Charles-André Assus. See LICENSE.

const ARMS = { baseline: "Serena", lsp: "Gleam MCP" };
const DIRECT_ENDINGS = [
  { id: "passed", title: "Solved" },
  { id: "wrong-result", title: "Wrong result" },
  { id: "does-not-compile", title: "Does not compile" },
  { id: "unsupported", title: "Unsupported" },
  { id: "error", title: "Tool error" },
];
const AGENT_ENDINGS = [
  ...DIRECT_ENDINGS.filter(({ id }) => id !== "unsupported"),
  { id: "time-limit", title: "Out of time" },
  { id: "budget-limit", title: "Out of budget" },
  { id: "server-failed", title: "Server did not start" },
];

function median(values) {
  const sorted = values.filter((value) => value !== null).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function measure(records, endings) {
  return {
    sessions: records.length,
    solved: records.filter(({ outcome }) => outcome === "passed").length,
    endings: Object.fromEntries(endings.map(({ id }) =>
      [id, records.filter(({ outcome }) => outcome === id).length])),
    wallMs: median(records.map(({ wallMs }) => wallMs)),
    setupMs: median(records.map(({ setupMs }) => setupMs)),
    payloadBytes: median(records.map(({ payloadBytes }) => payloadBytes ?? null)),
    costUsd: median(records.map(({ costUsd }) => costUsd)),
    turns: median(records.map(({ turns }) => turns)),
    toolCalls: median(records.map(({ toolCalls }) => Object.values(toolCalls).reduce((total, count) => total + count, 0))),
  };
}

function paired(records) {
  const rounds = new Map();
  for (const record of records) {
    const key = `${record.task} #${record.repetition}`;
    const round = rounds.get(key) ?? new Map();
    if (!Object.hasOwn(ARMS, record.arm) || round.has(record.arm)) {
      throw new Error(`Invalid arm for ${key}: ${record.arm}`);
    }
    round.set(record.arm, record);
    rounds.set(key, round);
  }
  if ([...rounds.values()].some((round) => round.size !== Object.keys(ARMS).length)) {
    throw new Error("Every reported repetition must have results from both arms.");
  }
  return records;
}

export function summarize(result, agent) {
  const { records: directRecords, ...metadata } = result;
  const records = paired(directRecords);
  const agentRecords = agent ? paired(agent.records) : [];
  const arms = Object.entries(ARMS).map(([id, title]) => ({ id, title }));
  const perArm = (subset, endings = DIRECT_ENDINGS) => Object.fromEntries(arms.map(({ id }) =>
    [id, measure(subset.filter(({ arm }) => arm === id), endings)]));
  const types = new Map(records.map(({ type, title, phase }) => [type, { title, phase }]));
  const taskTypes = Array.from(types, ([id, { title, phase }]) => ({
    id, title, phase, ...perArm(records.filter(({ type }) => type === id)),
  }));
  const comparable = new Set(taskTypes.filter((task) => arms.every(({ id }) =>
    task[id].endings.unsupported === 0)).map(({ id }) => id));
  const agentTasks = new Map(agentRecords.map(({ type, title }) => [type, title]));
  return {
    ...metadata, arms, taskTypes,
    overall: perArm(records.filter(({ type }) => comparable.has(type))),
    refactors: perArm(records.filter(({ phase }) => phase === "refactor")),
    // The outline starts the benchmark's cold symbol session. Later probes reuse it.
    setup: perArm(records.filter(({ type }) => type === "outline")),
    runs: records.map(({ response, detail, ...publicRecord }) => publicRecord),
    agent: agent && {
      arms,
      model: agent.model, effort: agent.effort, timeoutMs: agent.timeoutMs,
      budget: agent.budget, builtIns: agent.builtIns, repeat: agent.repeat,
      versions: [...new Set(agentRecords.map(({ agentVersion }) => agentVersion).filter(Boolean))],
      taskTypes: Array.from(agentTasks, ([id, title]) => ({
        id, title, ...perArm(agentRecords.filter(({ type }) => type === id), AGENT_ENDINGS),
      })),
      overall: perArm(agentRecords, AGENT_ENDINGS),
      runs: agentRecords.map(({ detail, ...publicRecord }) => publicRecord),
    },
  };
}

const escapeHtml = (text) =>
  String(text).replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);

// Shown where a session produced no figure, for example no cost because it never started
const MISSING = "n/a";

const count = (number, noun) => `${number} ${noun}${number === 1 ? "" : "s"}`;
const FORMAT = {
  solved: (group) => `${group.solved} of ${group.sessions}`,
  time(ms) {
    if (ms === null) return MISSING;
    return ms < 1000 ? `${ms.toFixed(1)} ms` : `${(ms / 1000).toFixed(2)} s`;
  },
  bytes: (bytes) => bytes === null ? MISSING : `${(bytes / 1024).toFixed(2)} KiB`,
  cost: (usd) => usd === null ? MISSING : `$${usd.toFixed(2)}`,
  count: (value) => value === null ? MISSING : String(Math.round(value)),
};

const ENDING_TITLE = Object.fromEntries([...DIRECT_ENDINGS, ...AGENT_ENDINGS].map(({ id, title }) => [id, title]));

// Colors and chrome follow the reference palette of the data-viz method: two
// categorical slots, text in ink tokens, hairline grid, one value axis per chart.
const STYLE = `
:root {
  color-scheme: light;
  --page: #f9f9f7; --surface: #fcfcfb; --ink: #0b0b0b; --ink-2: #52514e; --muted: #898781;
  --grid: #e1e0d9; --axis: #c3c2b7; --border: rgba(11,11,11,0.10);
  --arm-baseline: #2a78d6; --arm-lsp: #eb6834;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    color-scheme: dark;
    --page: #0d0d0d; --surface: #1a1a19; --ink: #f0efec; --ink-2: #c3c2b7; --muted: #898781;
    --grid: #2c2c2a; --axis: #383835; --border: rgba(255,255,255,0.10);
    --arm-baseline: #3987e5; --arm-lsp: #d95926;
  }
}
:root[data-theme="dark"] {
  color-scheme: dark;
  --page: #0d0d0d; --surface: #1a1a19; --ink: #f0efec; --ink-2: #c3c2b7; --muted: #898781;
  --grid: #2c2c2a; --axis: #383835; --border: rgba(255,255,255,0.10);
  --arm-baseline: #3987e5; --arm-lsp: #d95926;
}
* { box-sizing: border-box; }
body { margin: 0; padding: 32px 16px 48px; background: var(--page); color: var(--ink);
  font: 14px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; }
main { max-width: 1120px; margin: 0 auto; }
h1 { font-size: 24px; line-height: 1.2; margin: 0 0 6px; }
h2 { font-size: 15px; margin: 0 0 2px; }
p { margin: 0; }
.lede, .note, figcaption { color: var(--ink-2); }
.legend { display: flex; flex-wrap: wrap; gap: 20px; margin: 18px 0 14px; color: var(--ink-2); }
.key { display: inline-block; width: 12px; height: 12px; border-radius: 3px; margin-right: 7px; vertical-align: -1px; }
.key.baseline { background: var(--arm-baseline); }
.key.lsp { background: var(--arm-lsp); }
.card { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 16px 18px; }
.tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 12px; }
.tile .label { color: var(--ink-2); margin-bottom: 8px; }
.tile .row { display: flex; align-items: baseline; gap: 8px; }
.tile .value { font-size: 26px; font-weight: 600; line-height: 1.25; }
.tile .key { align-self: center; margin-right: 0; }
figure { margin: 12px 0 0; overflow-x: auto; }
figcaption { margin-bottom: 14px; }
svg { display: block; width: 100%; min-width: 860px; height: auto; }
svg text { fill: var(--ink-2); font-size: 12px; }
svg .category { fill: var(--ink); }
svg .panel { fill: var(--ink); font-weight: 600; }
svg .tick { fill: var(--muted); font-variant-numeric: tabular-nums; }
svg .grid { stroke: var(--grid); stroke-width: 1; }
svg .axis { stroke: var(--axis); stroke-width: 1; }
svg .bar.baseline { fill: var(--arm-baseline); }
svg .bar.lsp { fill: var(--arm-lsp); }
svg .hit { fill: transparent; }
svg .hit:hover + .bar, svg .hit:focus + .bar { opacity: 0.8; }
svg .hit:focus { outline: none; }
.table-card { margin-top: 12px; overflow-x: auto; }
:root[data-view="summary"] .detail-only { display: none; }
:root[data-view="summary"] body { padding: 24px 20px 28px; }
:root[data-view="summary"] .section-title { margin-top: 22px; }
table { border-collapse: collapse; width: 100%; font-variant-numeric: tabular-nums; }
th, td { text-align: left; padding: 6px 12px 6px 0; border-bottom: 1px solid var(--grid); white-space: nowrap; }
th { color: var(--ink-2); font-weight: 500; }
td.number, th.number { text-align: right; padding-right: 0; padding-left: 12px; }
tr:last-child td { border-bottom: 0; }
.note { margin: 14px 0; max-width: 88ch; }
.section-title { font-size: 19px; margin-top: 32px; }
a { color: var(--arm-baseline); }
#tip { position: fixed; pointer-events: none; background: var(--ink); color: var(--surface); padding: 6px 9px;
  border-radius: 6px; font-size: 12px; white-space: nowrap; opacity: 0; transform: translate(-50%, -130%); }
`;

// The page follows the system's light or dark setting. "?theme=light" or
// "?theme=dark" in the address pins one, for screenshots. One tooltip serves
// every mark, on hover and on keyboard focus.
const SCRIPT = `
const params = new URLSearchParams(location.search);
const theme = params.get("theme");
if (theme === "light" || theme === "dark") document.documentElement.dataset.theme = theme;
const view = params.get("view");
if (view === "summary") document.documentElement.dataset.view = view;
const tip = document.getElementById("tip");
function show(target, x, y) {
  tip.textContent = target.dataset.tip;
  tip.style.left = x + "px";
  tip.style.top = y + "px";
  tip.style.opacity = 1;
}
for (const mark of document.querySelectorAll("[data-tip]")) {
  mark.addEventListener("pointermove", (event) => show(mark, event.clientX, event.clientY));
  mark.addEventListener("pointerleave", () => (tip.style.opacity = 0));
  mark.addEventListener("focus", () => {
    const box = mark.getBoundingClientRect();
    show(mark, box.right, box.top + box.height / 2);
  });
  mark.addEventListener("blur", () => (tip.style.opacity = 0));
}
`;

const legend = (arms) =>
  `<div class="legend">${arms.map((arm) => `<span><span class="key ${arm.id}"></span>${escapeHtml(arm.title)}</span>`).join("")}</div>`;

function tile(label, arms, groups, format) {
  const rows = arms
    .map((arm) => `<div class="row"><span class="key ${arm.id}"></span><span class="value">${escapeHtml(format(groups[arm.id]))}</span></div>`)
    .join("");
  return `<div class="card tile"><div class="label">${escapeHtml(label)}</div>${rows}</div>`;
}

// A round number at or above `max` that splits into four even steps.
function axisEnd(max) {
  if (max === 0) return 4;
  const step = 10 ** Math.floor(Math.log10(max / 4 || 1));
  const nice = [1, 2, 2.5, 5, 10].map((factor) => factor * step).find((candidate) => candidate * 4 >= max);
  return nice * 4;
}

// The three measures drawn per task type. Each panel has its own value axis.
const PANELS = [
  {
    title: "Solved",
    value: (group) => group.solved,
    label: FORMAT.solved,
    tick: String,
    // The axis ends at the number of sessions, so a full bar means every session solved its task
    end: (groups) => Math.max(...groups.map((group) => group.sessions)),
    // Whole sessions only: at most four steps, each a whole number
    ticks(end) {
      const step = Math.ceil(end / 3);
      const ticks = Array.from({ length: Math.ceil(end / step) }, (_, index) => index * step);
      return [...ticks, end];
    },
  },
  {
    title: "Median tool time (log scale)",
    label: (group) => FORMAT.time(group.wallMs),
    value: (group) => group.wallMs === null ? null : Math.log10(1 + group.wallMs),
    end: (groups) => {
      const max = Math.max(...groups.map((group) => group.wallMs ?? 0));
      return Math.max(1, Math.ceil(2 * Math.log10(1 + max)) / 2);
    },
    ticks: (end) => [0, ...Array.from({ length: Math.floor(end) }, (_, step) => Math.log10(1 + 10 ** (step + 1)))]
      .filter((tick) => tick <= end),
    tick(amount) {
      const ms = Math.round(10 ** amount - 1);
      return ms >= 1000 ? `${ms / 1000} s` : `${ms} ms`;
    },
  },
  {
    title: "Median response size",
    value: (group) => group.payloadBytes === null ? null : group.payloadBytes / 1024,
    label: (group) => FORMAT.bytes(group.payloadBytes),
    tick: (amount) => `${Number(amount.toFixed(1))} KiB`,
  },
];

const AGENT_PANELS = [
  PANELS[0],
  {
    title: "Median cost",
    value: (group) => group.costUsd,
    label: (group) => FORMAT.cost(group.costUsd),
    tick: (amount) => `$${amount.toFixed(2)}`,
  },
  {
    title: "Median time",
    value: (group) => group.wallMs === null ? null : group.wallMs / 1000,
    label: (group) => FORMAT.time(group.wallMs),
    tick: (amount) => `${Number(amount.toFixed(1))} s`,
  },
];

// Layout of the task chart, in SVG user units, which are CSS pixels at full width
const CHART = { width: 1080, labels: 246, panelGap: 28, valueRoom: 64, header: 30, barHeight: 14, barGap: 2, groupGap: 16, footer: 22 };

/**
 * Horizontal bars per task type, one bar per arm, in one panel per measure.
 * The panels share the row labels, and every bar has its value printed at its tip.
 */
function taskChart(summary, { panels: measures = PANELS, caption, label }) {
  const { arms, taskTypes } = summary;
  const { width, labels, panelGap, valueRoom, header, barHeight, barGap, groupGap, footer } = CHART;
  const panelWidth = (width - labels - panelGap * (measures.length - 1)) / measures.length;
  const plot = panelWidth - valueRoom;
  const groupHeight = arms.length * (barHeight + barGap) - barGap + groupGap;
  const bottom = header + taskTypes.length * groupHeight - groupGap;
  const rowY = (index) => header + index * groupHeight;

  const rowLabels = taskTypes
    .map((type, index) => {
      const middle = rowY(index) + (groupHeight - groupGap) / 2 + 4;
      return `<text class="category" x="${labels - 14}" y="${middle}" text-anchor="end">${escapeHtml(type.title)}</text>`;
    })
    .join("");

  const panels = measures.map((unfitted, panelIndex) => {
    const left = labels + panelIndex * (panelWidth + panelGap);
    const groups = taskTypes.flatMap((type) => arms.map((arm) => type[arm.id]));
    const panel = unfitted.fitted?.(groups) ?? unfitted;
    const axis = panel.end?.(groups) ?? axisEnd(Math.max(...groups.map((group) => panel.value(group) ?? 0), 0));
    const x = (amount) => (amount / axis) * plot;

    const ticks = panel.ticks?.(axis) ?? [0, 1, 2, 3, 4].map((step) => (axis * step) / 4);
    const grid = ticks
      .map(
        (amount) =>
          `<line class="${amount === 0 ? "axis" : "grid"}" x1="${left + x(amount)}" x2="${left + x(amount)}" y1="${header - 6}" y2="${bottom + 6}"/>` +
          `<text class="tick" x="${left + x(amount)}" y="${bottom + footer}" text-anchor="middle">${escapeHtml(panel.tick(amount, axis))}</text>`
      )
      .join("");

    const bars = taskTypes
      .map((type, index) =>
        arms
          .map((arm, position) => {
            const group = type[arm.id];
            const length = x(panel.value(group) ?? 0);
            const y = rowY(index) + position * (barHeight + barGap);
            const text = group.endings.unsupported === group.sessions ? "Unsupported" : panel.label(group);
            // Square at the baseline, rounded at the data end
            const radius = Math.min(4, length);
            const shape = `M${left},${y} h${length - radius} a${radius},${radius} 0 0 1 ${radius},${radius} v${barHeight - 2 * radius} a${radius},${radius} 0 0 1 -${radius},${radius} h-${length - radius} z`;
            const tip = `${type.title} · ${arm.title} · ${panel.title}: ${text} (${count(group.sessions, "session")})`;
            return (
              `<rect class="hit" tabindex="0" x="${left}" y="${y - barGap / 2}" width="${panelWidth}" height="${barHeight + barGap}" data-tip="${escapeHtml(tip)}"/>` +
              `<path class="bar ${arm.id}" d="${shape}"/>` +
              `<text x="${left + length + 6}" y="${y + barHeight - 3}">${escapeHtml(text)}</text>`
            );
          })
          .join("")
      )
      .join("");

    return `<text class="panel" x="${left}" y="12">${escapeHtml(panel.title)}</text>${grid}${bars}`;
  }).join("");

  return (
    `<figure class="card chart"><h2>By kind of task</h2><figcaption>${caption}</figcaption>` +
    `<svg viewBox="0 0 ${width} ${bottom + footer + 6}" role="img" aria-label="${escapeHtml(label)}">` +
    `${rowLabels}${panels}</svg></figure>`
  );
}

// One row per arm, one column per way a session can end
function endingsTable(summary, endings) {
  const head = endings.map(({ title }) => `<th class="number">${escapeHtml(title)}</th>`).join("");
  const rows = summary.arms
    .map((arm) => {
      const cells = endings.map(({ id }) => `<td class="number">${summary.overall[arm.id].endings[id]}</td>`).join("");
      return `<tr><td><span class="key ${arm.id}"></span>${escapeHtml(arm.title)}</td>${cells}</tr>`;
    })
    .join("");
  return `<div class="card table-card detail-only"><h2>Outcomes on shared tasks</h2><table><thead><tr><th>Arm</th>${head}</tr></thead><tbody>${rows}</tbody></table></div>`;
}

function runsTable(summary) {
  const rows = summary.runs.map((run) => {
    const sites = run.referenceSites;
    const references = sites ? `${sites.correct}/${sites.expected} with ${sites.found - sites.correct} extra` : MISSING;
    return `<tr><td>${escapeHtml(run.title)}</td><td>${run.repetition}</td>`
      + `<td><span class="key ${run.arm}"></span>${escapeHtml(ARMS[run.arm])}</td>`
      + `<td>${escapeHtml(ENDING_TITLE[run.outcome])}</td>`
      + `<td class="number">${FORMAT.time(run.setupMs)}</td><td class="number">${FORMAT.time(run.wallMs)}</td>`
      + `<td class="number">${FORMAT.bytes(run.payloadBytes ?? null)}</td>`
      + `<td class="number">${run.lspCalls}</td><td class="number">${FORMAT.count(run.changedFiles)}</td>`
      + `<td>${references}</td></tr>`;
  }).join("");
  return `<div class="card table-card detail-only"><h2>Every recorded call</h2><table><thead><tr><th>Task</th><th>Pair</th><th>Arm</th><th>Outcome</th>`
    + `<th class="number">MCP setup</th><th class="number">Tool time</th><th class="number">Response</th><th class="number">Calls</th>`
    + `<th class="number">Files</th><th>Reference sites</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

function agentSection(agent) {
  const { arms, overall, runs } = agent;
  const tiles = [
    tile("Tasks solved", arms, overall, FORMAT.solved),
    tile("Median cost per session", arms, overall, (group) => FORMAT.cost(group.costUsd)),
    tile("Median time per session", arms, overall, (group) => FORMAT.time(group.wallMs)),
    tile("Median tool calls per session", arms, overall, (group) => FORMAT.count(group.toolCalls)),
  ].join("");
  const rows = runs.map((run) => {
    const tools = Object.values(run.toolCalls).reduce((total, calls) => total + calls, 0);
    return `<tr><td>${escapeHtml(run.title)}</td><td>${run.repetition}</td>`
      + `<td><span class="key ${run.arm}"></span>${escapeHtml(ARMS[run.arm])}</td>`
      + `<td>${escapeHtml(ENDING_TITLE[run.outcome])}</td>`
      + `<td class="number">${FORMAT.time(run.wallMs)}</td><td class="number">${FORMAT.cost(run.costUsd)}</td>`
      + `<td class="number">${FORMAT.count(run.turns)}</td><td class="number">${tools}</td>`
      + `<td class="number">${run.lspCalls}</td><td class="number">${FORMAT.count(run.changedFiles)}</td>`
      + `<td class="number">${run.apiRetries}</td></tr>`;
  }).join("");
  return `
<h2 class="section-title">Agent refactorings</h2>
<p class="note">${escapeHtml(agent.model)} at ${escapeHtml(agent.effort)} effort in Claude Code ${escapeHtml(agent.versions.join(", "))}. Both arms receive the same prompts and built-ins ${escapeHtml(agent.builtIns.join(", "))}. There are ${count(agent.repeat, "pair")} per task. Sessions run one at a time, with a ${FORMAT.time(agent.timeoutMs)} limit and a ${FORMAT.cost(agent.budget)} API budget each. Costs are the estimates reported by Claude Code.</p>
<div class="tiles">${tiles}</div>
${taskChart(agent, { panels: AGENT_PANELS, caption: "Medians include sessions that did not solve the task. Costs are sensitive to prompt cache use.", label: "Agent tasks solved, median cost and median time by workload and arm." })}
${endingsTable(agent, AGENT_ENDINGS)}
<div class="card table-card detail-only"><h2>Every agent session</h2><table><thead><tr><th>Task</th><th>Pair</th><th>Arm</th><th>Outcome</th><th class="number">Time</th><th class="number">Cost</th><th class="number">Turns</th><th class="number">Tool calls</th><th class="number">MCP calls</th><th class="number">Files</th><th class="number">API retries</th></tr></thead><tbody>${rows}</tbody></table></div>
<p class="note detail-only">A session solves its task when its final edits match the expected changes and Lustre compiles for both Erlang and JavaScript. Verification time is outside the timed session.</p>
`;
}

export function renderReport(summary) {
  const { arms, overall, setup, capabilities, modules, lines, repeat, gleam, revision } = summary;
  const serverLabel = (id) => `${ARMS[id]} ${capabilities[id]?.version ?? "unknown"}`;
  const tiles = [
    tile("Shared tasks solved", arms, overall, FORMAT.solved),
    tile("Median tool time", arms, overall, (group) => FORMAT.time(group.wallMs)),
    tile("Median cold outline", arms, setup, (group) => FORMAT.time(group.wallMs)),
    tile("Median response size", arms, overall, (group) => FORMAT.bytes(group.payloadBytes)),
  ].join("");

  return `<!doctype html>
<html lang="en" data-theme="dark">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Lustre benchmark · Serena vs Gleam MCP</title>
<style>${STYLE}</style>
</head>
<body>
<main>
<h1>Serena vs Gleam MCP on Lustre</h1>
<p class="lede"><a href="${escapeHtml(summary.repository)}/tree/${escapeHtml(revision)}">Lustre ${escapeHtml(summary.version)}</a> · ${modules} modules · ${lines.toLocaleString("en-US")} lines · ${escapeHtml(gleam)}</p>
<p class="lede">${escapeHtml(serverLabel("baseline"))} and ${escapeHtml(serverLabel("lsp"))} · ${escapeHtml(summary.platform)} · Node ${escapeHtml(summary.node)}</p>
${legend(arms)}
${summary.agent ? agentSection(summary.agent) : ""}
<h2 class="section-title">Direct MCP calls</h2>
<p class="note">${count(repeat, "pair")} per task.</p>
<div class="tiles">${tiles}</div>
${taskChart(summary, { caption: "Paired calls on the same Lustre revision. Medians include any completed or timed-out call. Response size is the serialized MCP result in KiB.", label: "Tasks solved, median tool time and median response size per workload and arm." })}
${endingsTable(summary, DIRECT_ENDINGS)}
${runsTable(summary)}
<p class="note detail-only">Each arm starts from the same pinned checkout and a copy of the same warm compiler cache, with network access disabled. MCP setup is launch, initialization and tool listing. The first outline call includes any lazy language-server startup. Later probes use the same session. Each rename starts a fresh session. Tool time ends when the MCP response arrives. Rename verification runs afterward and requires an exact diff plus successful Erlang and JavaScript checks. Extras and missing reference sites both count against correctness. Serena runs directly with its Gleam adapter and with editing enabled. Shared totals count operations that both arms offer. The package lookup exercises Gleam MCP's dedicated installed API search.</p>
${(summary.scoringNotes ?? []).map((note) => `<p class="note detail-only">${escapeHtml(note)}</p>`).join("")}
<p class="note detail-only">The Elm benchmark report generator supplies the paired bars, summary cards, outcome tables and light/dark styles. <a href="summary.json">Summary JSON</a></p>
</main>
<div id="tip" role="tooltip"></div>
<script>${SCRIPT}</script>
</body>
</html>
`;
}
