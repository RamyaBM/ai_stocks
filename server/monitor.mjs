#!/usr/bin/env node
// AI Boop stock watch: runs on a schedule (GitHub Actions), with no laptop needed.
// For every stock in server/watchlist.json it learns the company's smart levels from 2 years of prices,
// checks the latest price, and when something unusual happens sends an alert to Telegram and/or email,
// with a short AI explanation from recent news (Claude Haiku + the agent's tools).
//
//   node server/monitor.mjs              check now, alert on new signals
//   node server/monitor.mjs --dry-run    show what would be sent; send nothing, save nothing
//   node server/monitor.mjs --force      alert on every current signal, even ones already sent (for demos)
//   node server/monitor.mjs --test       send one test message to check Telegram / email
//   node server/monitor.mjs --simulate=drop   real history, pretend today's price fell past the first stock's
//                                        usual pullback, and send that alert (marked SIMULATED, nothing saved).
//                                        Also --simulate=rise or --simulate=bigday; add --symbols=TSLA,NVDA to pick stocks.
//   node server/monitor.mjs --chat-id    print your Telegram chat id (after you message your bot)
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchChart, getQuote } from '../src/agent/tools.js';
import { computeLevels, evaluateSignals } from '../src/agent/signals.js';
import { runAgent } from '../src/agent/loop.js';
import { notify, channels, findTelegramChatIds } from './notify.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CONFIG = join(HERE, 'watchlist.json');
const STATE = join(HERE, 'state.json');

/**
 * One full check. Everything outside (network, clock, files, sending) is passed in, so tests can run it.
 * Returns { alerts: [{symbol, signals, message}], state, errors }.
 */
export async function runCheck({ config, state = {}, fetchImpl = fetch, now = () => Date.now(), send = notify, apiKey = process.env.ANTHROPIC_API_KEY, force = false, dryRun = false, simulate = null, log = console.log }) {
  const ctx = { fetch: fetchImpl, now, storage: memoryStorage() };
  const alerts = [], errors = [];
  const next = structuredClone(state);
  next.signals ??= {};

  for (const symbol of config.stocks || []) {
    if (simulate?.symbols?.length && !simulate.symbols.includes(String(symbol).toUpperCase())) continue;
    try {
      const quote = await getQuote(ctx, symbol);
      const { bars } = await fetchChart(ctx, symbol, 'range=2y&interval=1d');
      const levels = computeLevels(bars);
      if (!levels) { log(`${symbol}: not enough history yet`); continue; }
      const simulated = simulate && (!simulate.symbols?.length || simulate.symbols.includes(quote.symbol));
      if (simulate && !simulated) continue;
      if (simulated) pretendPrice(quote, levels, simulate.scenario);
      const signals = evaluateSignals(levels, quote);
      for (const f of (config.fixed_levels || []).filter((x) => x.symbol?.toUpperCase() === quote.symbol)) {
        if (Number.isFinite(f.above) && quote.price >= f.above) signals.push({ id: `above-${f.above}`, direction: 'up', title: `Above your level of ${f.above}`, detail: `You asked to hear when it went above ${f.above}.` });
        if (Number.isFinite(f.below) && quote.price <= f.below) signals.push({ id: `below-${f.below}`, direction: 'down', title: `Below your level of ${f.below}`, detail: `You asked to hear when it went below ${f.below}.` });
      }

      // Alert once per signal; it re-arms after the condition has cleared. Big-day alerts are once per trading day.
      const keyOf = (s) => `${quote.symbol}:${s.id}${s.id === 'bigday' ? ':' + quote.market_day : ''}`;
      const activeNow = new Set(signals.map(keyOf));
      for (const k of Object.keys(next.signals)) if (k.startsWith(`${quote.symbol}:`) && !activeNow.has(k)) delete next.signals[k];
      const fresh = signals.filter((s) => force || simulated || !next.signals[keyOf(s)]);
      log(`${quote.symbol} ${quote.price} (${quote.change_pct}% today) · thresholds ${levels.low_threshold} / ${levels.high_threshold} · signals: ${signals.map((s) => s.id).join(', ') || 'none'}${fresh.length ? ` · NEW: ${fresh.map((s) => s.id).join(', ')}` : ''}`);
      if (!fresh.length) continue;

      const why = config.explain_with_ai !== false && apiKey ? await explain({ quote, signals: fresh, apiKey, ctx, fetchImpl, now, simulated }).catch((e) => `(Couldn't get an AI explanation: ${e.message})`) : null;
      const message = buildMessage(quote, levels, fresh, why);
      if (simulated) { message.subject = `🧪 SIMULATED · ${message.subject}`; message.lines.unshift('TEST ALERT: the history and levels are real, but this price is pretend.', ''); }
      if (!dryRun) await send(message);
      if (!simulated) for (const s of fresh) next.signals[keyOf(s)] = { at: new Date(now()).toISOString(), price: quote.price };
      alerts.push({ symbol: quote.symbol, signals: fresh, message });
    } catch (e) {
      errors.push({ symbol, error: e.message });
      log(`${symbol}: ${e.message}`);
    }
  }
  next.lastRun = new Date(now()).toISOString();
  return { alerts, state: next, errors };
}

/** For --simulate: moves the latest price just past a smart level, keeping everything else real. */
export function pretendPrice(quote, levels, scenario = 'drop') {
  const r2 = (x) => Math.round(x * 100) / 100;
  const prev = quote.previous_close || quote.price;
  if (scenario === 'rise') quote.price = r2(Math.max(levels.high_threshold, quote.price) * 1.01);
  else if (scenario === 'bigday') quote.price = r2(prev * (1 - (Math.max(2, 2.5 * levels.daily_move_pct) + 1) / 100));
  else quote.price = r2(Math.min(levels.low_threshold, quote.price) * 0.99);
  quote.change = r2(quote.price - prev);
  quote.change_pct = r2(((quote.price - prev) / prev) * 100);
  return quote;
}

function memoryStorage() {
  const m = {};
  return { get: async (k) => ({ [k]: m[k] }), set: async (o) => Object.assign(m, o) };
}

/** Asks the agent to explain the move from recent news, in a few bullets. */
async function explain({ quote, signals, apiKey, ctx, fetchImpl, now, simulated }) {
  const question = `${simulated ? 'THIS IS A SIMULATED TEST: the price below is pretend, so just summarize the latest real news, and say no news explains a move if none does.\n\n' : ''}${quote.name} (${quote.symbol}) is at ${quote.price} ${quote.currency || ''}, ${quote.change_pct}% today. These alerts just fired:\n${signals.map((s) => `- ${s.title}: ${s.detail}`).join('\n')}\n\nUse search_stock_news (last 3-7 days) to find what may be behind this move. Reply with at most 3 short bullets, each with a date and source. Facts only: no buy/sell advice, no predictions. If the news doesn't explain it, say so.`;
  const r = await runAgent({ question, apiKey, ctx, fetchImpl, maxTurns: 4, today: new Date(now()).toISOString().slice(0, 10) });
  return r.answer.trim();
}

export function buildMessage(quote, levels, signals, why) {
  const down = signals.every((s) => s.direction === 'down'), up = signals.every((s) => s.direction === 'up');
  const icon = down ? '📉' : up ? '📈' : '⚠️';
  const lines = [
    `${quote.name}: ${quote.price} ${quote.currency || ''} (${quote.change_pct > 0 ? '+' : ''}${quote.change_pct}% today)`,
    '',
    ...signals.flatMap((s) => [`• ${s.title}`, `  ${s.detail}`]),
    '',
    `Smart levels: low ${levels.low_threshold} · high ${levels.high_threshold} · 52-week ${levels.low_52w.price}–${levels.high_52w.price}`,
  ];
  if (why) lines.push('', 'Why it may be moving (AI summary of recent news):', why);
  lines.push('', 'Information to help you decide, not advice. Prices are delayed.');
  return { subject: `${icon} ${quote.symbol}: ${signals.map((s) => s.title).join(' · ')}`, lines, link: `https://finance.yahoo.com/quote/${encodeURIComponent(quote.symbol)}` };
}

// ---------- command line ----------
const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const args = new Set(process.argv.slice(2));
  try {
    if (args.has('--chat-id')) {
      const chats = await findTelegramChatIds();
      console.log(chats.length ? chats.map((c) => `TELEGRAM_CHAT_ID=${c.id}   (${c.name})`).join('\n') : 'No chats yet. Open your bot in Telegram, press Start, send it "hi", then run this again.');
      process.exit(0);
    }
    const c = channels();
    if (!c.telegram && !c.email && !args.has('--dry-run')) console.log('No Telegram or email settings found, so alerts will only be printed here. See server/SETUP.md.');
    if (args.has('--test')) {
      const sent = await notify({ subject: '✅ AI Boop stock watch is connected', lines: ['This is a test message. You will get alerts here when a stock on your watchlist does something unusual.'], link: null });
      console.log(sent.length ? `Test message sent to: ${sent.join(', ')}` : 'Nothing is configured to send to. See server/SETUP.md.');
      process.exit(0);
    }
    const config = JSON.parse(await readFile(CONFIG, 'utf8'));
    const state = await readFile(STATE, 'utf8').then(JSON.parse).catch(() => ({}));
    const dryRun = args.has('--dry-run');
    const argv = process.argv.slice(2);
    const simArg = argv.find((x) => x.startsWith('--simulate'));
    const symArg = argv.find((x) => x.startsWith('--symbols='));
    const simulate = simArg ? { scenario: simArg.split('=')[1] || 'drop', symbols: symArg ? symArg.split('=')[1].split(',').map((x) => x.trim().toUpperCase()) : [(config.stocks || [])[0]] } : null;
    if (simulate && !['drop', 'rise', 'bigday'].includes(simulate.scenario)) throw new Error('Use --simulate=drop, --simulate=rise or --simulate=bigday.');
    if (simulate) console.log(`SIMULATION (${simulate.scenario}) for ${simulate.symbols.join(', ')}: real history, pretend price. Nothing is saved.\n`);
    const r = await runCheck({ config, state, force: args.has('--force'), dryRun, simulate, send: c.telegram || c.email ? notify : async (m) => { console.log(`\n--- alert ---\n${m.subject}\n${m.lines.join('\n')}\n`); return []; } });
    if (dryRun) for (const a of r.alerts) console.log(`\n--- would send ---\n${a.message.subject}\n${a.message.lines.join('\n')}\n`);
    else if (!simulate) await writeFile(STATE, JSON.stringify(r.state, null, 2) + '\n');
    console.log(`\nDone: ${r.alerts.length} alert(s)${dryRun ? ' (dry run, nothing sent)' : ''}, ${r.errors.length} error(s).`);
    process.exit(r.errors.length && r.errors.length === (config.stocks || []).length ? 1 : 0);
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
