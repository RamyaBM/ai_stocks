#!/usr/bin/env node
// Step 5 benchmark: runs the baseline task set through two (or three) models using the exact code path
// the extension uses (streaming + schema validation + one retry), and writes a results table.
//
//   node benchmark/run.mjs                      # Claude Haiku vs Claude Sonnet (+ Gemini Flash if GEMINI_API_KEY is set)
//   node benchmark/run.mjs --runs 3             # repeat every task 3 times per model (default 2)
//   node benchmark/run.mjs --models claude-haiku-5-5,gemini-3.8-flash
//   node benchmark/run.mjs --dry-run            # no network, fake models: checks the pipeline for free
//
// Keys come from the environment: ANTHROPIC_API_KEY (Claude), GEMINI_API_KEY (Gemini).
// Writes benchmark/RESULTS.md (the table for your repository) and benchmark/results/results.json (raw data).
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TASKS, checkExpectations } from './baseline-tasks.mjs';
import { claudeBrief } from '../src/brief/summarize.js';
import { geminiBrief } from '../src/brief/gemini.js';

const HERE = dirname(fileURLToPath(import.meta.url));
console.info = () => {};   // keep the extension's per-attempt logs out of the progress output

// USD per million tokens, list prices checked December 2026 (Claude docs; Gemini API pricing page).
// Haiku: prompts up to 100K tokens (all of these are far below). Gemini 3.8 Flash: introductory price through 2026-12-31.
const MODELS = {
  'claude-haiku-5-5': { label: 'Claude Haiku 5.5', provider: 'claude', in: 0.10, out: 0.50 },
  'claude-sonnet-5-5': { label: 'Claude Sonnet 5.5', provider: 'claude', in: 2.00, out: 10.00 },
  'gemini-3.8-flash': { label: 'Gemini 3.8 Flash', provider: 'gemini', in: 0.75, out: 3.75 },
};

// ---------- arguments ----------
const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : dflt; };
const DRY = args.includes('--dry-run');
const RUNS = Math.max(1, Number(opt('runs', 2)) || 2);
const CONCURRENCY = Math.max(1, Number(opt('concurrency', 3)) || 3);
const taskFilter = opt('tasks', null)?.split(',');
const tasks = taskFilter ? TASKS.filter((t) => taskFilter.includes(t.id)) : TASKS;
let models = opt('models', null)?.split(',').map((s) => s.trim()).filter(Boolean);
if (!models) models = ['claude-haiku-5-5', 'claude-sonnet-5-5', ...(process.env.GEMINI_API_KEY || DRY ? ['gemini-3.8-flash'] : [])];
for (const m of models) if (!MODELS[m]) { console.error(`Unknown model "${m}". Known: ${Object.keys(MODELS).join(', ')}`); process.exit(2); }

const keys = { claude: process.env.ANTHROPIC_API_KEY, gemini: process.env.GEMINI_API_KEY };
if (!DRY) for (const m of models) {
  const p = MODELS[m].provider;
  if (!keys[p]) {
    console.error(p === 'claude'
      ? 'ANTHROPIC_API_KEY is not set. In Terminal run:  read -s ANTHROPIC_API_KEY && export ANTHROPIC_API_KEY   then paste your key and press Enter.'
      : 'GEMINI_API_KEY is not set (needed for Gemini). Run:  read -s GEMINI_API_KEY && export GEMINI_API_KEY   or leave Gemini out with --models.');
    process.exit(2);
  }
}

// ---------- a fake network for --dry-run ----------
function fakeFetch(seed) {
  let s = seed;
  const rand = () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);
  const brief = { lead: 'A dry-run lead about Nimbus Gemini Ultra 4 Swift Claude.', top_stories: [{ name: 'Demo', text: 'A demo story.' }], outages: [], for_builders: [], worth_a_look: [] };
  return async (url, init) => {
    const body = JSON.parse(init.body);
    const gemini = url.includes('googleapis');
    const retry = gemini ? body.contents.length > 1 : body.messages.length > 1;
    const text = !retry && rand() < 0.15 ? JSON.stringify({ ...brief, outages: [{ service: 'X', status: 'down', text: 'x' }] }) : JSON.stringify(brief);
    const enc = new TextEncoder();
    const events = gemini
      ? [...text.match(/[\s\S]{1,20}/g).map((t) => ({ candidates: [{ content: { parts: [{ text: t }] } }] })), { candidates: [{ finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 900, candidatesTokenCount: 150, thoughtsTokenCount: 200 } }]
      : [{ type: 'message_start', message: { usage: { input_tokens: 1000, output_tokens: 1 } } }, ...text.match(/[\s\S]{1,20}/g).map((t) => ({ type: 'content_block_delta', delta: { type: 'text_delta', text: t } })), { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 180 } }];
    const delay = 5 + rand() * 20;
    return new Response(new ReadableStream({ async start(c) {
      for (const e of events) { await new Promise((r) => setTimeout(r, delay)); c.enqueue(enc.encode(`data: ${JSON.stringify(e)}\n\n`)); }
      c.close();
    } }), { status: 200 });
  };
}

// ---------- one brief ----------
async function runOne(model, task, run) {
  const m = MODELS[model];
  const fetchImpl = DRY ? fakeFetch(run * 7919 + task.id.length * 104729 + model.length) : fetch;
  const fn = m.provider === 'claude' ? claudeBrief : geminiBrief;
  const t0 = Date.now();
  const row = { model, task: task.id, run, startedAt: new Date().toISOString() };
  try {
    const r = await fn({ digest: task.digest, apiKey: keys[m.provider] || 'dry-run', model, fetchImpl });
    const fails = checkExpectations(r.value, task.expect);
    Object.assign(row, {
      validFinal: true, validFirst: r.log[0].ok, attempts: r.attempts, success: fails.length === 0, checkFailures: fails,
      latencyMs: r.latencyMs, firstTokenMs: r.firstTokenMs, usage: r.usage, errors: r.log.flatMap((l) => l.errors), brief: r.value,
    });
  } catch (e) {
    Object.assign(row, {
      validFinal: false, validFirst: e.log ? !!e.log[0]?.ok : false, attempts: e.log?.length || 0, success: false, checkFailures: [],
      latencyMs: e.latencyMs ?? Date.now() - t0, firstTokenMs: e.firstTokenMs ?? null, usage: e.usage || { input_tokens: 0, output_tokens: 0 },
      errors: e.log ? e.log.flatMap((l) => l.errors) : [], apiError: e.code === 'INVALID' ? null : e.message,
    });
    if (/key was rejected/i.test(e.message)) { console.error(`\n${m.label}: ${e.message}`); process.exit(1); }
  }
  row.costUsd = (row.usage.input_tokens * m.in + row.usage.output_tokens * m.out) / 1e6;
  return row;
}

async function pool(jobs, n, onDone) {
  const out = []; let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, jobs.length) }, async () => {
    while (next < jobs.length) { const i = next++; out[i] = await jobs[i](); onDone(out[i]); }
  }));
  return out;
}

// ---------- stats and table ----------
const pct = (a, b) => (b ? `${Math.round((a / b) * 100)}%` : '–');
const quantile = (xs, q) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.ceil(q * s.length) - 1)]; };
const sec = (ms) => (ms == null ? '–' : `${(ms / 1000).toFixed(1)} s`);
const usd = (x) => (x >= 0.01 ? `$${x.toFixed(3)}` : `$${x.toFixed(5)}`);

function summarize(rows, model) {
  const r = rows.filter((x) => x.model === model);
  const answered = r.filter((x) => !x.apiError);
  const cost = r.reduce((a, x) => a + x.costUsd, 0);
  return {
    model, label: MODELS[model].label, n: r.length,
    success: r.filter((x) => x.success).length,
    validFirst: r.filter((x) => x.validFirst).length,
    validFinal: r.filter((x) => x.validFinal).length,
    retries: r.filter((x) => x.attempts > 1).length,
    apiErrors: r.length - answered.length,
    p50: quantile(answered.map((x) => x.latencyMs), 0.5),
    p95: quantile(answered.map((x) => x.latencyMs), 0.95),
    ttft: quantile(answered.map((x) => x.firstTokenMs).filter((x) => x != null), 0.5),
    costPer: r.length ? cost / r.length : 0, cost,
    tokensIn: r.reduce((a, x) => a + x.usage.input_tokens, 0), tokensOut: r.reduce((a, x) => a + x.usage.output_tokens, 0),
  };
}

function markdown(rows, stats, meta) {
  const head = '| Model | Briefs | Success | Valid JSON (1st try) | Valid JSON (after retry) | Median latency | p95 latency | Median time to first token | Cost per brief | Total cost |\n|---|---|---|---|---|---|---|---|---|---|';
  const lines = stats.map((s) => `| ${s.label} | ${s.n} | ${pct(s.success, s.n)} | ${pct(s.validFirst, s.n)} | ${pct(s.validFinal, s.n)} | ${sec(s.p50)} | ${sec(s.p95)} | ${sec(s.ttft)} | ${usd(s.costPer)} | ${usd(s.cost)} |`);
  const perTask = ['| Task | ' + stats.map((s) => s.label).join(' | ') + ' |', '|---|' + stats.map(() => '---').join('|') + '|',
    ...tasks.map((t) => `| ${t.id} | ` + stats.map((s) => {
      const r = rows.filter((x) => x.model === s.model && x.task === t.id);
      return `${r.filter((x) => x.success).length}/${r.length}`;
    }).join(' | ') + ' |')];
  const problems = rows.filter((x) => !x.success).map((x) => `- **${MODELS[x.model].label}**, ${x.task} (run ${x.run}): ${x.apiError ? `API error: ${x.apiError}` : !x.validFinal ? `invalid after retry: ${x.errors.at(-1)}` : x.checkFailures.join('; ')}`);
  const retried = rows.filter((x) => x.attempts > 1).map((x) => `- **${MODELS[x.model].label}**, ${x.task} (run ${x.run}): ${x.errors[0]}${x.validFinal ? ' → fixed on retry' : ''}`);
  return `# AI Boop: structured-output benchmark

${meta.dry ? '> **DRY RUN** with fake models and no network: these numbers only show that the pipeline works. Run without `--dry-run` for real results.\n\n' : ''}Run ${meta.date} · ${tasks.length} tasks × ${RUNS} runs per model · same prompt, schema, streaming and single retry the extension uses.

${head}
${lines.join('\n')}

**How to read it**
- **Success**: the final reply is valid JSON for the schema *and* passes the task's content checks (right outage statuses, the lead is about the main story, no invented stories on a quiet day, no markdown in fields, ignores a prompt injection).
- **Valid JSON (1st try)**: the first reply parsed and passed the schema with no retry. **After retry**: valid after at most one retry that included the validation errors.
- **Latency**: from sending the request to having a validated brief, including any retry. **Time to first token**: when streamed text starts to appear.
- **Cost**: from the token counts each API reported, at list prices (USD per million tokens, input / output): ${models.map((m) => `${MODELS[m].label} $${MODELS[m].in} / $${MODELS[m].out}`).join('; ')}.${models.includes('gemini-3.8-flash') ? ' Gemini 3.8 Flash at its introductory price through 2026-12-31; Gemini thinking tokens are billed as output and included.' : ''}

## Success by task

${perTask.join('\n')}

## Retries

${retried.length ? retried.join('\n') : 'No reply needed a retry.'}

## Failures

${problems.length ? problems.join('\n') : 'None.'}

Raw data for every brief: \`benchmark/results/results.json\`. Reproduce: \`node benchmark/run.mjs --runs ${RUNS}\`.
`;
}

// ---------- main ----------
const jobs = [];
for (let run = 1; run <= RUNS; run++) for (const t of tasks) for (const m of models) jobs.push(() => runOne(m, t, run));
console.log(`${DRY ? 'DRY RUN · ' : ''}${tasks.length} tasks × ${RUNS} runs × ${models.length} models = ${jobs.length} briefs\n`);
let done = 0;
const rows = await pool(jobs, CONCURRENCY, (r) => {
  done++;
  const mark = r.success ? '✓' : r.validFinal ? '~' : '✗';
  process.stdout.write(`${String(done).padStart(3)}/${jobs.length} ${mark} ${MODELS[r.model].label.padEnd(18)} ${r.task.padEnd(17)} ${sec(r.latencyMs).padStart(7)}${r.attempts > 1 ? '  (retried)' : ''}${r.apiError ? `  ${r.apiError}` : ''}\n`);
});
const stats = models.map((m) => summarize(rows, m));
const meta = { date: new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC', dry: DRY };
const md = markdown(rows, stats, meta);
await mkdir(join(HERE, 'results'), { recursive: true });
await writeFile(join(HERE, DRY ? 'RESULTS-dry-run.md' : 'RESULTS.md'), md);
await writeFile(join(HERE, 'results', DRY ? 'results-dry-run.json' : 'results.json'), JSON.stringify({ meta: { ...meta, runs: RUNS, models, prices: MODELS }, stats, rows }, null, 2));
console.log('\n' + md.split('\n').slice(0, 9 + stats.length).join('\n'));
console.log(`\nWrote benchmark/${DRY ? 'RESULTS-dry-run.md' : 'RESULTS.md'} and benchmark/results/${DRY ? 'results-dry-run.json' : 'results.json'}`);
