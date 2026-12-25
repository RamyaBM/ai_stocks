// The stock agent's tools. Each tool has a name, a description the model reads, a JSON schema for its
// input, and run(input, ctx). Errors are thrown as ToolError with a message that tells the model how to
// fix the call; runTool() turns them into an error result instead of crashing the loop.
//
// ctx = { fetch, now: () => ms, storage: { get(key), set(obj) } } so the tools also run in tests and in
// the service worker.
import { calculate as calc, CalcError } from './calc.js';
import { parseFeed } from '../background/rss.js';
import { analyzeTrend } from './trend.js';
import { computeLevels, evaluateSignals } from './signals.js';

export class ToolError extends Error {}

const YF = 'https://query1.finance.yahoo.com';
const SYMBOL_RE = /^[A-Za-z0-9.\-^=]{1,15}$/;
const round = (x, d = 2) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 10 ** d) / 10 ** d);
const day = (sec, offsetSec = 0) => new Date((sec + offsetSec) * 1000).toISOString().slice(0, 10);

async function getJson(ctx, url, what) {
  let res;
  try { res = await ctx.fetch(url, { signal: AbortSignal.timeout(15000) }); }
  catch (e) { throw new ToolError(`Could not reach ${what} (${e?.name === 'TimeoutError' ? 'timed out after 15 s' : 'network error'}). Try again once; if it fails again, tell the user the data source is unavailable.`); }
  const body = await res.json().catch(() => null);
  return { res, body };
}

function checkSymbol(symbol) {
  if (typeof symbol !== 'string' || !SYMBOL_RE.test(symbol.trim())) {
    throw new ToolError(`"${symbol}" is not a ticker symbol. Use a symbol like "NVDA" or "MSFT"; if you only know the company name, call find_ticker first.`);
  }
  return symbol.trim().toUpperCase();
}

/** Daily bars from Yahoo's v8 chart endpoint (no API key). Shared by several tools and the price watch. */
export async function fetchChart(ctx, symbol, params) {
  const sym = checkSymbol(symbol);
  const { res, body } = await getJson(ctx, `${YF}/v8/finance/chart/${encodeURIComponent(sym)}?${params}`, 'the stock price service');
  const err = body?.chart?.error;
  if (res.status === 404 || err?.code === 'Not Found' || (res.ok && !body?.chart?.result?.[0])) {
    throw new ToolError(`No price data for "${sym}": the ticker may be wrong or delisted. Call find_ticker with the company name to get the right symbol.`);
  }
  if (res.status === 429) throw new ToolError('The stock price service is rate-limiting requests. Wait a moment and try once more; do not loop.');
  if (!res.ok) throw new ToolError(`The stock price service answered HTTP ${res.status}${err?.description ? ` (${err.description})` : ''}. Try once more; if it fails again, tell the user.`);
  const r = body.chart.result[0];
  const q = r.indicators?.quote?.[0] || {};
  const bars = (r.timestamp || []).map((t, i) => ({ t, date: day(t, r.meta?.gmtoffset || 0), close: q.close?.[i] })).filter((b) => Number.isFinite(b.close));
  return { sym, meta: r.meta || {}, bars };
}

/** Latest price and the change since the previous close. */
export async function getQuote(ctx, symbol) {
  const { sym, meta, bars } = await fetchChart(ctx, symbol, 'range=5d&interval=1d');
  const price = Number.isFinite(meta.regularMarketPrice) ? meta.regularMarketPrice : bars.at(-1)?.close;
  if (!Number.isFinite(price)) throw new ToolError(`No current price for ${sym}. Markets may be closed for a long holiday; try get_price_history instead.`);
  const marketDay = meta.regularMarketTime ? day(meta.regularMarketTime, meta.gmtoffset || 0) : bars.at(-1)?.date;
  // The previous close is the last full bar before the current market day.
  const prevBar = [...bars].reverse().find((b) => b.date < marketDay);
  const prev = prevBar?.close ?? meta.previousClose ?? meta.chartPreviousClose;
  return {
    symbol: sym,
    name: meta.longName || meta.shortName || sym,
    exchange: meta.fullExchangeName || meta.exchangeName || null,
    currency: meta.currency || null,
    price: round(price),
    previous_close: round(prev),
    change: round(price - prev),
    change_pct: round(((price - prev) / prev) * 100),
    as_of: meta.regularMarketTime ? new Date(meta.regularMarketTime * 1000).toISOString() : null,
    market_day: marketDay,
  };
}

// ------------------------------------------------------------------------------------------------
export const TOOLS = [
  {
    name: 'find_ticker',
    description: 'Look up the stock ticker symbol for a company name (e.g. "Nvidia" → NVDA). Use this whenever you are not sure of the exact symbol, instead of guessing.',
    input_schema: {
      type: 'object',
      properties: { company: { type: 'string', description: 'Company or fund name, e.g. "Microsoft" or "Taiwan Semiconductor".' } },
      required: ['company'],
      additionalProperties: false,
    },
    async run({ company }, ctx) {
      const { res, body } = await getJson(ctx, `${YF}/v1/finance/search?q=${encodeURIComponent(company)}&quotesCount=6&newsCount=0`, 'the ticker search');
      if (!res.ok) throw new ToolError(`The ticker search answered HTTP ${res.status}. Try once more, or use a well-known symbol if you are certain of it.`);
      const matches = (body?.quotes || [])
        .filter((q) => q.symbol && ['EQUITY', 'ETF', 'INDEX', 'MUTUALFUND'].includes(q.quoteType))
        .slice(0, 5)
        .map((q) => ({ symbol: q.symbol, name: q.longname || q.shortname || q.symbol, exchange: q.exchDisp || q.exchange || null, type: q.quoteType }));
      if (!matches.length) throw new ToolError(`No ticker found for "${company}". Try the official company name (e.g. "Alphabet" for Google, "Meta Platforms" for Facebook).`);
      return { query: company, matches, note: 'The first match is usually the main US listing.' };
    },
  },
  {
    name: 'get_stock_price',
    description: 'Get the latest price of one stock, its previous close and today\'s change in % (delayed market data from Yahoo Finance). Use for "how is X doing now" questions.',
    input_schema: {
      type: 'object',
      properties: { symbol: { type: 'string', description: 'Ticker symbol, e.g. "NVDA". Use find_ticker first if unsure.' } },
      required: ['symbol'],
      additionalProperties: false,
    },
    run: ({ symbol }, ctx) => getQuote(ctx, symbol),
  },
  {
    name: 'get_price_history',
    description: 'Get daily closing prices for one stock over the last N calendar days, with each day\'s % change and the biggest up and down days. Use to see how a stock moved on specific dates or over a period.',
    input_schema: {
      type: 'object',
      properties: {
        symbol: { type: 'string', description: 'Ticker symbol, e.g. "MSFT".' },
        days: { type: 'integer', minimum: 5, maximum: 180, description: 'How many calendar days back to look (5-180). Default 30.' },
      },
      required: ['symbol'],
      additionalProperties: false,
    },
    async run({ symbol, days = 30 }, ctx) {
      const now = Math.floor(ctx.now() / 1000);
      // Ask for one extra week so the first day in the window has a previous close to compare with.
      const { sym, meta, bars } = await fetchChart(ctx, symbol, `period1=${now - (days + 7) * 86400}&period2=${now}&interval=1d`);
      const from = day(now - days * 86400, meta.gmtoffset || 0);
      const rows = [];
      bars.forEach((b, i) => {
        if (b.date < from) return;
        const prev = bars[i - 1]?.close;
        rows.push({ date: b.date, close: round(b.close), change_pct: prev ? round(((b.close - prev) / prev) * 100) : null });
      });
      if (!rows.length) throw new ToolError(`No trading days for ${sym} in the last ${days} days. Try a longer period.`);
      const moves = rows.filter((r) => r.change_pct != null);
      const by = (f) => moves.reduce((a, b) => (f(b.change_pct, a.change_pct) ? b : a), moves[0]);
      const startClose = bars.find((b) => b.date >= from) && bars[bars.findIndex((b) => b.date >= from) - 1]?.close;
      return {
        symbol: sym,
        currency: meta.currency || null,
        period: `${rows[0].date} to ${rows.at(-1).date}`,
        trading_days: rows.length,
        close_before_period: round(startClose),
        last_close: rows.at(-1).close,
        change_over_period_pct: startClose ? round(((rows.at(-1).close - startClose) / startClose) * 100) : null,
        biggest_gain_day: moves.length ? by((a, b) => a > b) : null,
        biggest_drop_day: moves.length ? by((a, b) => a < b) : null,
        days: rows,
      };
    },
  },
  {
    name: 'analyze_trend',
    description: 'Analyze a stock\'s journey over the last 6 months or 1 year: highest and lowest close (with dates), how far today is from them, and the turning points where it peaked and started falling or bottomed out and started rising, as a list of up/down legs. Use for "how has X done", "when did it peak", "when did it start recovering".',
    input_schema: {
      type: 'object',
      properties: {
        symbol: { type: 'string', description: 'Ticker symbol, e.g. "NVDA".' },
        period: { type: 'string', enum: ['6mo', '1y'], description: 'How far back to look: "6mo" or "1y". Default "1y".' },
        swing_pct: { type: 'number', minimum: 3, maximum: 30, description: 'How big a move (in %) counts as a real turn (3-30). Smaller finds more turning points. Default 8.' },
      },
      required: ['symbol'],
      additionalProperties: false,
    },
    async run({ symbol, period = '1y', swing_pct = 8 }, ctx) {
      const { sym, meta, bars } = await fetchChart(ctx, symbol, `range=${period}&interval=1d`);
      const a = analyzeTrend(bars, swing_pct);
      if (!a) throw new ToolError(`Not enough price history for ${sym} over ${period}. Try get_price_history with fewer days.`);
      return { symbol: sym, name: meta.longName || meta.shortName || sym, currency: meta.currency || null, period, trading_days: bars.length, ...a };
    },
  },
  {
    name: 'get_smart_levels',
    description: 'Get a stock\'s smart alert levels, learned from its own last 2 years: its usual pullback and usual rally (median swing sizes), the price where it would have fallen / risen as much as it usually does, its 52-week high and low, its usual daily move, and which of these signals are active right now. Use for "is X unusually low/high now?" or "at what price should I be alerted?".',
    input_schema: {
      type: 'object',
      properties: { symbol: { type: 'string', description: 'Ticker symbol, e.g. "AAPL".' } },
      required: ['symbol'],
      additionalProperties: false,
    },
    async run({ symbol }, ctx) {
      const quote = await getQuote(ctx, symbol);
      const { bars } = await fetchChart(ctx, quote.symbol, 'range=2y&interval=1d');
      const levels = computeLevels(bars);
      if (!levels) throw new ToolError(`Not enough history for ${quote.symbol} to learn its usual swings (needs about 3 months). Use get_price_history instead.`);
      return { symbol: quote.symbol, name: quote.name, currency: quote.currency, price: quote.price, change_pct_today: quote.change_pct, ...levels, signals_now: evaluateSignals(levels, quote), note: 'Levels describe how this stock has usually moved; they are not predictions or advice.' };
    },
  },
  {
    name: 'search_stock_news',
    description: 'Search recent news headlines about a company or topic (Google News), newest first, each with its date and source. Use to find what happened and when; then compare dates with get_price_history.',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What to search for, e.g. "Nvidia stock" or "Microsoft earnings".' },
        days: { type: 'integer', minimum: 1, maximum: 30, description: 'Only news from the last N days (1-30). Default 7.' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    async run({ query, days = 7 }, ctx) {
      const url = `https://news.google.com/rss/search?q=${encodeURIComponent(`${query} when:${days}d`)}&hl=en-US&gl=US&ceid=US:en`;
      let res;
      try { res = await ctx.fetch(url, { signal: AbortSignal.timeout(15000) }); }
      catch { throw new ToolError('Could not reach the news search. Try once more; if it fails, answer without news and say so.'); }
      if (!res.ok) throw new ToolError(`The news search answered HTTP ${res.status}. Try once more with a simpler query.`);
      const since = ctx.now() - days * 86400e3;
      const all = parseFeed(await res.text())
        .filter((i) => !i.ts || i.ts >= since)
        .filter((i) => !/^[A-Z0-9_]+(\s*-\s*[^-]+)?$/.test(i.title.trim()))     // drop placeholder titles like "META_TITLE_QUOTE"
        .sort((a, b) => b.ts - a.ts)
        .map((i) => {
          const m = i.title.match(/^(.*) - ([^-]+)$/);       // Google News titles end with " - Source"
          return { date: i.ts ? new Date(i.ts).toISOString().slice(0, 10) : null, title: m ? m[1].trim() : i.title, source: m ? m[2].trim() : null, url: i.url };
        });
      // The same story is often syndicated (e.g. Motley Fool on Yahoo and Nasdaq): keep it once, listing every source.
      const byTitle = new Map();
      for (const it of all) {
        const k = it.title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
        const seen = byTitle.get(k);
        if (seen) { if (it.source && !seen.sources.includes(it.source)) seen.sources.push(it.source); }
        else byTitle.set(k, { ...it, sources: it.source ? [it.source] : [] });
      }
      // Spread the results over the whole period: at most 3 headlines per day, up to 25 in all.
      const perDay = {}, items = [];
      for (const it of byTitle.values()) {
        if ((perDay[it.date] = (perDay[it.date] || 0) + 1) > 3) continue;
        const { source, sources, ...rest } = it;
        items.push({ ...rest, source: sources.join(', ') || null });
        if (items.length >= 25) break;
      }
      if (!items.length) throw new ToolError(`No news found for "${query}" in the last ${days} days. Try a broader query (just the company name) or more days.`);
      const dates = [...new Set(items.map((i) => i.date).filter(Boolean))];
      return { query, days, note: 'Dates are publication dates in UTC. Duplicate stories are merged; at most 3 per day so the whole period is covered.', days_with_news: dates.length, found_before_trimming: all.length, results: items };
    },
  },
  {
    name: 'calculate',
    description: 'Evaluate an arithmetic expression exactly. ALWAYS use this for any math (percentages, sums, returns, averages) instead of computing in your head. Supports + - * / ^, parentheses, pi, e and the functions sqrt, exp, ln, log10, abs, round(x, digits), min, max, pow, fib(n) (Fibonacci with fib(1)=1, fib(2)=1, fib(3)=2).',
    input_schema: {
      type: 'object',
      properties: { expression: { type: 'string', description: 'Only numbers and math, e.g. "(1050.5 - 1000) / 1000 * 100". No words or units.' } },
      required: ['expression'],
      additionalProperties: false,
    },
    async run({ expression }) {
      try { return { expression, result: calc(expression) }; }
      catch (e) { if (e instanceof CalcError) throw new ToolError(e.message); throw e; }
    },
  },
  {
    name: 'watch_price',
    description: 'Start monitoring a stock in the background and send the user a Chrome notification as soon as its price goes above or below a level. Keeps working after this conversation ends (checked about every minute while Chrome is open).',
    input_schema: {
      type: 'object',
      properties: {
        symbol: { type: 'string', description: 'Ticker symbol, e.g. "AAPL".' },
        condition: { type: 'string', enum: ['above', 'below'], description: 'Notify when the price goes above or below the level.' },
        price: { type: 'number', exclusiveMinimum: 0, description: 'The price level, in the stock\'s own currency.' },
      },
      required: ['symbol', 'condition', 'price'],
      additionalProperties: false,
    },
    async run({ symbol, condition, price }, ctx) {
      const q = await getQuote(ctx, symbol);
      if (condition === 'above' ? q.price > price : q.price < price) {
        throw new ToolError(`${q.symbol} is already ${condition} ${price} (now ${q.price} ${q.currency || ''}), so a watch would fire at once. Tell the user, or pick a level on the other side of the current price.`);
      }
      const { 'agent.watches': watches = [] } = await ctx.storage.get('agent.watches');
      if (watches.length >= 10) throw new ToolError('There are already 10 price watches, the maximum. Ask the user to remove one on the agent page first.');
      const w = { id: `w${ctx.now().toString(36)}`, symbol: q.symbol, name: q.name, condition, price, currency: q.currency, createdAt: ctx.now(), lastPrice: q.price };
      await ctx.storage.set({ 'agent.watches': [...watches, w] });
      return { watching: true, symbol: q.symbol, condition, price, current_price: q.price, currency: q.currency, distance_pct: round(((price - q.price) / q.price) * 100), note: 'The user will get a Chrome notification when it happens. They can see or remove watches on the agent page.' };
    },
  },
];

const BY_NAME = Object.fromEntries(TOOLS.map((t) => [t.name, t]));

/** Checks a tool input against the tool's schema. Returns a list of problems (empty = fine). */
export function checkInput(tool, input) {
  const s = tool.input_schema, errs = [];
  if (!input || typeof input !== 'object' || Array.isArray(input)) return ['The input must be a JSON object.'];
  for (const k of s.required || []) if (input[k] === undefined || input[k] === '') errs.push(`Missing required field "${k}".`);
  for (const [k, v] of Object.entries(input)) {
    const p = s.properties[k];
    if (!p) { errs.push(`Unknown field "${k}". Allowed: ${Object.keys(s.properties).join(', ')}.`); continue; }
    if (p.type === 'string' && typeof v !== 'string') errs.push(`"${k}" must be a string.`);
    if (p.type === 'number' && (typeof v !== 'number' || !Number.isFinite(v))) errs.push(`"${k}" must be a number (no quotes or currency signs).`);
    if (p.type === 'integer' && !Number.isInteger(v)) errs.push(`"${k}" must be a whole number.`);
    if (p.enum && !p.enum.includes(v)) errs.push(`"${k}" must be one of: ${p.enum.join(', ')}.`);
    if (typeof v === 'number' && p.minimum != null && v < p.minimum) errs.push(`"${k}" must be at least ${p.minimum}.`);
    if (typeof v === 'number' && p.maximum != null && v > p.maximum) errs.push(`"${k}" must be at most ${p.maximum}.`);
    if (typeof v === 'number' && p.exclusiveMinimum != null && v <= p.exclusiveMinimum) errs.push(`"${k}" must be more than ${p.exclusiveMinimum}.`);
  }
  return errs;
}

/** Runs one tool call. Never throws: returns { ok, result } or { ok: false, error } for the model to read. */
export async function runTool(name, input, ctx) {
  const tool = BY_NAME[name];
  if (!tool) return { ok: false, error: `There is no tool called "${name}". Available tools: ${TOOLS.map((t) => t.name).join(', ')}.` };
  const problems = checkInput(tool, input);
  if (problems.length) return { ok: false, error: `Invalid input for ${name}: ${problems.join(' ')}` };
  try { return { ok: true, result: await tool.run(input, ctx) }; }
  catch (e) {
    if (e instanceof ToolError) return { ok: false, error: e.message };
    return { ok: false, error: `${name} failed unexpectedly (${e?.message || e}). Try a different approach or tell the user.` };
  }
}

/** Tool definitions in the shape the Claude Messages API expects. */
export const toolSpecs = () => TOOLS.map(({ name, description, input_schema }) => ({ name, description, input_schema }));
