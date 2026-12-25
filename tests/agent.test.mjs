// Stock agent: calculator, tools (with fake Yahoo Finance and Google News), the loop, and price watches.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { calculate } from '../src/agent/calc.js';
import { TOOLS, runTool, checkInput, toolSpecs } from '../src/agent/tools.js';
import { runAgent, toMarkdownLog } from '../src/agent/loop.js';
import { checkWatches } from '../src/agent/watch.js';

const NOW = Date.parse('2026-12-18T21:00:00Z');                 // a Friday, after the US close
const DAY = 86400;
const sec = (iso) => Date.parse(iso) / 1000;

// ---------- fakes ----------
function chart(symbol, closes, { last = '2026-12-18T21:00:00Z', price } = {}) {
  // closes: [[ 'YYYY-MM-DD', close ], ...] at 14:30 UTC (market open) like Yahoo's daily bars
  return {
    chart: {
      result: [{
        meta: { symbol, currency: 'USD', longName: `${symbol} Inc.`, exchangeName: 'NMS', gmtoffset: -18000, regularMarketPrice: price ?? closes.at(-1)[1], regularMarketTime: sec(last) },
        timestamp: closes.map(([d]) => sec(`${d}T14:30:00Z`)),
        indicators: { quote: [{ close: closes.map(([, c]) => c) }] },
      }],
      error: null,
    },
  };
}
const NVDA = [['2026-12-11', 100], ['2026-12-14', 102], ['2026-12-15', 99.96], ['2026-12-16', 104.96], ['2026-12-17', 104], ['2026-12-18', 110]];
const rss = (items) => `<?xml version="1.0"?><rss><channel>${items.map(([t, d]) => `<item><title>${t}</title><link>https://news.example/${encodeURIComponent(t)}</link><pubDate>${new Date(d).toUTCString()}</pubDate></item>`).join('')}</channel></rss>`;

function fakeNet(extra = {}) {
  const calls = [];
  const store = {};
  const fetch = async (url) => {
    calls.push(url);
    const u = new URL(url);
    if (u.hostname === 'query1.finance.yahoo.com' && u.pathname.startsWith('/v1/finance/search')) {
      const q = u.searchParams.get('q').toLowerCase();
      const quotes = q.includes('nvidia') ? [{ symbol: 'NVDA', longname: 'NVIDIA Corporation', exchDisp: 'NASDAQ', quoteType: 'EQUITY' }, { symbol: 'NVD.F', shortname: 'NVIDIA', quoteType: 'EQUITY' }] : [];
      return Response.json({ quotes });
    }
    if (u.hostname === 'query1.finance.yahoo.com' && u.pathname.startsWith('/v8/finance/chart/')) {
      const sym = decodeURIComponent(u.pathname.split('/').pop());
      if (extra.chart?.[sym]) return Response.json(extra.chart[sym]);
      if (sym === 'NVDA') return Response.json(chart('NVDA', NVDA));
      return Response.json({ chart: { result: null, error: { code: 'Not Found', description: 'No data found, symbol may be delisted' } } }, { status: 404 });
    }
    if (u.hostname === 'news.google.com') {
      return new Response(rss([['Nvidia unveils new chip - Reuters', '2026-12-16T13:00:00Z'], ['Old story - Blog', '2026-11-01T00:00:00Z'], ['Nvidia stock slips on export worries - CNBC', '2026-12-15T18:00:00Z']]));
    }
    throw new Error('unexpected url ' + url);
  };
  const storage = { get: async (k) => ({ [k]: store[k] }), set: async (o) => Object.assign(store, o) };
  return { ctx: { fetch, now: () => NOW, storage }, calls, store };
}

// ---------- calculator ----------
test('calculate handles the class example and gives fix-it errors', () => {
  const sum = calculate('exp(fib(1)) + exp(fib(2)) + exp(fib(3)) + exp(fib(4)) + exp(fib(5)) + exp(fib(6))');
  assert.ok(Math.abs(sum - (2 * Math.E + Math.exp(2) + Math.exp(3) + Math.exp(5) + Math.exp(8))) < 1e-9);
  assert.equal(calculate('(1100 - 1000) / 1000 * 100'), 10);
  assert.equal(calculate('2^3^2'), 512);
  assert.equal(calculate('-2^2'), -4);
  assert.equal(calculate('round(10/3, 2)'), 3.33);
  assert.throws(() => calculate('5%'), /Write percentages as fractions/);
  assert.throws(() => calculate('NVDA * 2'), /Unknown name "nvda"/);
  assert.throws(() => calculate('1/0'), /Division by zero/);
  assert.throws(() => calculate('2 3'), /forget an operator/);
});

// ---------- tool definitions ----------
test('every tool has a clear name, a description and a schema with described fields', () => {
  assert.ok(TOOLS.length >= 3);
  for (const t of TOOLS) {
    assert.match(t.name, /^[a-z_]+$/);
    assert.ok(t.description.length > 40, t.name);
    assert.equal(t.input_schema.type, 'object');
    for (const [k, p] of Object.entries(t.input_schema.properties)) assert.ok(p.description, `${t.name}.${k} needs a description`);
  }
  assert.deepEqual(Object.keys(toolSpecs()[0]), ['name', 'description', 'input_schema']);
});

test('bad tool input is rejected with a message the model can act on', async () => {
  const { ctx } = fakeNet();
  assert.match((await runTool('get_price_history', { symbol: 'NVDA', days: 400 }, ctx)).error, /"days" must be at most 180/);
  assert.match((await runTool('watch_price', { symbol: 'NVDA', condition: 'over', price: '120' }, ctx)).error, /one of: above, below.*must be a number/);
  assert.match((await runTool('get_stock_price', { ticker: 'NVDA' }, ctx)).error, /Missing required field "symbol".*Unknown field "ticker"/);
  assert.match((await runTool('get_weather', {}, ctx)).error, /no tool called "get_weather".*find_ticker/);
  assert.match((await runTool('get_stock_price', { symbol: 'Nvidia Corp' }, ctx)).error, /not a ticker symbol.*find_ticker/);
  assert.match((await runTool('get_stock_price', { symbol: 'NOPE' }, ctx)).error, /No price data for "NOPE".*find_ticker/);
  assert.equal(checkInput(TOOLS[0], { company: 'x' }).length, 0);
});

test('find_ticker returns real-looking matches, or says how to search better', async () => {
  const { ctx } = fakeNet();
  const ok = await runTool('find_ticker', { company: 'Nvidia' }, ctx);
  assert.equal(ok.result.matches[0].symbol, 'NVDA');
  assert.match((await runTool('find_ticker', { company: 'zzzz' }, ctx)).error, /official company name/);
});

test('get_stock_price compares with the previous trading day', async () => {
  const { ctx } = fakeNet();
  const r = (await runTool('get_stock_price', { symbol: 'nvda' }, ctx)).result;
  assert.deepEqual([r.symbol, r.price, r.previous_close, r.change, r.change_pct, r.market_day], ['NVDA', 110, 104, 6, 5.77, '2026-12-18']);
});

test('get_price_history gives daily % moves and the biggest days', async () => {
  const { ctx, calls } = fakeNet();
  const r = (await runTool('get_price_history', { symbol: 'NVDA', days: 5 }, ctx)).result;
  assert.match(calls[0], /period1=\d+&period2=\d+&interval=1d/);
  assert.deepEqual(r.days.map((d) => d.date), ['2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18']);
  assert.deepEqual(r.days.map((d) => d.change_pct), [2, -2, 5, -0.91, 5.77]);
  assert.equal(r.close_before_period, 100);
  assert.equal(r.change_over_period_pct, 10);
  assert.equal(r.biggest_gain_day.date, '2026-12-18');
  assert.equal(r.biggest_drop_day.date, '2026-12-15');
});

test('search_stock_news returns dated headlines with sources, newest first, inside the window', async () => {
  const { ctx, calls } = fakeNet();
  const r = (await runTool('search_stock_news', { query: 'Nvidia stock', days: 14 }, ctx)).result;
  assert.match(decodeURIComponent(calls[0]), /q=Nvidia stock when:14d/);
  assert.deepEqual(r.results.map((x) => [x.date, x.source]), [['2026-12-16', 'Reuters'], ['2026-12-15', 'CNBC']]);
  assert.equal(r.results[0].title, 'Nvidia unveils new chip');
});

test('watch_price stores a watch, refuses one that would fire at once, and the background check notifies', async () => {
  const net = fakeNet();
  assert.match((await runTool('watch_price', { symbol: 'NVDA', condition: 'above', price: 100 }, net.ctx)).error, /already above 100/);
  const ok = await runTool('watch_price', { symbol: 'NVDA', condition: 'above', price: 112.2 }, net.ctx);
  assert.equal(ok.result.watching, true);
  assert.equal(ok.result.distance_pct, 2);
  assert.equal(net.store['agent.watches'].length, 1);

  const sent = [];
  assert.equal(await checkWatches(net.ctx, (n) => sent.push(n)), 0);          // still 110
  assert.equal(net.store['agent.watches'][0].lastPrice, 110);
  const later = fakeNet({ chart: { NVDA: chart('NVDA', [...NVDA.slice(0, -1), ['2026-12-18', 113]]) } });
  later.store['agent.watches'] = net.store['agent.watches'];
  assert.equal(await checkWatches(later.ctx, (n) => sent.push(n)), 1);
  assert.match(sent[0].title, /NVDA is above 112.2/);
  assert.match(sent[0].url, /finance\.yahoo\.com\/quote\/NVDA/);
  assert.equal(later.store['agent.watches'].length, 0);                        // a watch fires once
});

// ---------- the loop ----------
function fakeClaude(script) {
  const bodies = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    bodies.push(structuredClone(body));
    const step = script[bodies.length - 1];
    if (!step) throw new Error('the agent called the LLM too many times');
    return Response.json(typeof step === 'function' ? step(body) : step);
  };
  return { fetchImpl, bodies };
}
const toolUse = (id, name, input, text) => ({ stop_reason: 'tool_use', usage: { input_tokens: 500, output_tokens: 50 }, content: [...(text ? [{ type: 'text', text }] : []), { type: 'tool_use', id, name, input }] });
const final = (text) => ({ stop_reason: 'end_turn', usage: { input_tokens: 900, output_tokens: 120 }, content: [{ type: 'text', text }] });

test('the loop carries the whole history into every LLM call and shows each step', async () => {
  const { ctx } = fakeNet();
  const { fetchImpl, bodies } = fakeClaude([
    toolUse('t1', 'find_ticker', { company: 'Nvidia' }, 'First I will look up the ticker.'),
    toolUse('t2', 'get_price_history', { symbol: 'NVDA', days: 5 }, 'Now the last 5 days of prices.'),
    toolUse('t3', 'calculate', { expression: '1000 * 110 / 100' }, 'Now the value of $1,000.'),
    final('$1,000 five days ago would be worth **$1,100** today (+10%).'),
  ]);
  const events = [];
  const r = await runAgent({ question: 'If I had put $1,000 into Nvidia 5 days ago?', apiKey: 'k', ctx, fetchImpl, onEvent: (e) => events.push(e), today: '2026-12-18' });

  assert.deepEqual(bodies.map((b) => b.messages.length), [1, 3, 5, 7], 'query, then +LLM response +tool result each turn');
  const lastSent = bodies[3].messages;
  assert.deepEqual(lastSent.map((m) => m.role), ['user', 'assistant', 'user', 'assistant', 'user', 'assistant', 'user']);
  assert.equal(lastSent[2].content[0].type, 'tool_result');
  assert.equal(lastSent[2].content[0].tool_use_id, 't1');
  assert.match(lastSent[6].content[0].content, /"result":110/);
  assert.equal(bodies[0].tools.length, TOOLS.length);
  assert.match(bodies[0].system, /Today is 2026-12-18/);
  assert.equal(bodies[0].model, 'claude-haiku-5-5');

  assert.deepEqual(events.map((e) => e.type), ['llm', 'tool', 'llm', 'tool', 'llm', 'tool', 'llm', 'final']);
  assert.equal(r.answer, '$1,000 five days ago would be worth **$1,100** today (+10%).');
  assert.deepEqual(r.usage, { input_tokens: 2400, output_tokens: 270 });

  const log = toMarkdownLog({ question: 'Q', events, when: new Date(NOW) });
  for (const s of ['## LLM call 1 (sent 1 message of history', '**Tool call:** `find_ticker({"company":"Nvidia"})`', '**Tool result** from `get_price_history` (ok', '## Final answer', 'tool calls: 3 (find_ticker, get_price_history, calculate)']) assert.ok(log.includes(s), s);
});

test('a tool error goes back to the model as is_error, and the model can recover', async () => {
  const { ctx } = fakeNet();
  const { fetchImpl, bodies } = fakeClaude([
    toolUse('a', 'get_stock_price', { symbol: 'NVIDIA' }),
    toolUse('b', 'get_stock_price', { symbol: 'NVDA' }),
    final('NVDA is at 110 USD.'),
  ]);
  const r = await runAgent({ question: 'Nvidia price?', apiKey: 'k', ctx, fetchImpl });
  const res = bodies[1].messages[2].content[0];
  assert.equal(res.is_error, true);
  assert.match(res.content, /No price data for \\"NVIDIA\\".*find_ticker/);
  assert.equal(r.events.filter((e) => e.type === 'tool' && !e.ok).length, 1);
  assert.equal(r.answer, 'NVDA is at 110 USD.');
});

test('several tool calls in one turn are all answered in the next message', async () => {
  const { ctx } = fakeNet();
  const two = { stop_reason: 'tool_use', usage: {}, content: [{ type: 'tool_use', id: 'x', name: 'calculate', input: { expression: '1+1' } }, { type: 'tool_use', id: 'y', name: 'calculate', input: { expression: '2*3' } }] };
  const { fetchImpl, bodies } = fakeClaude([two, final('2 and 6')]);
  await runAgent({ question: 'q', apiKey: 'k', ctx, fetchImpl });
  assert.deepEqual(bodies[1].messages[2].content.map((c) => c.tool_use_id), ['x', 'y']);
});

test('the loop stops after the step limit and asks for a final answer without tools', async () => {
  const { ctx } = fakeNet();
  const loop = (b) => (b.tool_choice.type === 'none' ? final('Best answer from what I have.') : toolUse(`t${b.messages.length}`, 'calculate', { expression: '1+1' }));
  const { fetchImpl, bodies } = fakeClaude(Array(4).fill(loop));
  const r = await runAgent({ question: 'q', apiKey: 'k', ctx, fetchImpl, maxTurns: 3 });
  assert.equal(bodies.length, 3);
  assert.equal(bodies[2].tool_choice.type, 'none');
  assert.match(JSON.stringify(bodies[2].messages.at(-1)), /used all your tool steps/);
  assert.equal(bodies[2].messages.at(-1).role, 'user');
  assert.equal(r.answer, 'Best answer from what I have.');
});

test('API errors stop the run with a clear message', async () => {
  const { ctx } = fakeNet();
  const fetchImpl = async () => Response.json({ error: { message: 'invalid x-api-key' } }, { status: 401 });
  await assert.rejects(runAgent({ question: 'q', apiKey: 'k', ctx, fetchImpl }), /API key was rejected/);
});

// ---------- trend analysis (tracker + analyze_trend tool) ----------
import { analyzeTrend, describeLegs } from '../src/agent/trend.js';

test('analyzeTrend finds the high, the low and the turning points', () => {
  const closes = [100, 105, 112, 120, 118, 110, 104, 98, 101, 108, 115, 125, 130, 126, 119, 121];
  const bars = closes.map((c, i) => ({ date: `2026-01-${String(i + 1).padStart(2, '0')}`, close: c }));
  const a = analyzeTrend(bars, 8);
  assert.deepEqual(a.highest, { date: '2026-01-13', price: 130 });
  assert.deepEqual(a.lowest, { date: '2026-01-08', price: 98 });
  assert.deepEqual(a.turning_points.map((p) => [p.type, p.date, p.price]), [['peak', '2026-01-04', 120], ['trough', '2026-01-08', 98], ['peak', '2026-01-13', 130]]);
  assert.deepEqual(a.legs.map((l) => [l.direction, l.change_pct, l.ongoing]), [['up', 20, false], ['down', -18.33, false], ['up', 32.65, false], ['down', -6.92, true]]);
  assert.equal(a.below_high_pct, -6.92);
  assert.equal(a.change_pct, 21);
  const words = describeLegs(a).map((l) => l.text);
  assert.equal(words[0], 'Rose 20% from $100.00 (Jan 1, 2026) to a peak of $120.00 (Jan 4, 2026)');
  assert.equal(words[1], 'Fell 18.33% from $120.00 (Jan 4, 2026) to a low of $98.00 (Jan 8, 2026)');
  assert.match(words[3], /to \$121\.00, the latest close \(Jan 16, 2026\)/);
  // A smaller threshold finds more turns; a huge one finds none.
  assert.equal(analyzeTrend(bars, 15).turning_points.length, 2);           // the 8% pullback from 130 no longer counts
  assert.deepEqual(analyzeTrend(bars, 30).turning_points.map((p) => p.type), ["trough"]);   // only the 33% rise from 98 is big enough
  assert.equal(analyzeTrend(bars.slice(0, 1)), null);
});

test('the analyze_trend tool returns the journey for a ticker', async () => {
  const { ctx, calls } = fakeNet();
  const r = await runTool('analyze_trend', { symbol: 'NVDA', period: '6mo', swing_pct: 4 }, ctx);
  assert.ok(r.ok, r.error);
  assert.match(calls[0], /range=6mo&interval=1d/);
  assert.deepEqual([r.result.symbol, r.result.highest.price, r.result.lowest.price], ['NVDA', 110, 99.96]);
  assert.ok(r.result.legs.length >= 2);
  assert.match((await runTool('analyze_trend', { symbol: 'NVDA', period: '5y' }, ctx)).error, /one of: 6mo, 1y/);
});

test('search_stock_news merges syndicated duplicates and covers the whole period', async () => {
  const items = [];
  for (let d = 1; d <= 14; d++) for (let k = 0; k < 6; k++) items.push([`Story ${d}-${k} - Site${k}`, `2026-12-${String(4 + d).padStart(2, '0')}T12:00:00Z`]);
  items.push(['Story 14-0 - Nasdaq', '2026-12-18T11:00:00Z']);                  // same story on another site
  const ctx = { now: () => Date.parse('2026-12-19T00:00:00Z'), fetch: async () => new Response(rss(items)) };
  const r = (await runTool('search_stock_news', { query: 'x', days: 14 }, ctx)).result;
  assert.equal(r.results.length, 25);
  assert.ok(r.days_with_news >= 8, 'not just the newest 2 days');
  assert.ok(Object.values(r.results.reduce((m, i) => ((m[i.date] = (m[i.date] || 0) + 1), m), {})).every((n) => n <= 3));
  const merged = r.results.find((i) => i.title === 'Story 14-0');
  assert.equal(merged.source, 'Site0, Nasdaq');
});
