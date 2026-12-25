// Continuous monitoring for watch_price: checked by the service worker about once a minute.
import { getQuote } from './tools.js';

export const WATCH_ALARM = 'price-watch';

/**
 * Checks every active watch once. Calls notify({ title, message, url }) for each one that crossed its level,
 * removes those, and stores the latest price on the others. Returns the number that fired.
 */
export async function checkWatches(ctx, notify) {
  const { 'agent.watches': watches = [] } = await ctx.storage.get('agent.watches');
  if (!watches.length) return 0;
  const keep = [];
  let fired = 0;
  const quotes = {};
  for (const w of watches) {
    try {
      quotes[w.symbol] ??= await getQuote(ctx, w.symbol);
      const p = quotes[w.symbol].price;
      if (w.condition === 'above' ? p >= w.price : p <= w.price) {
        fired++;
        notify({
          title: `${w.condition === 'above' ? '📈' : '📉'} ${w.symbol} is ${w.condition} ${w.price}`,
          message: `${w.name || w.symbol} is now ${p} ${w.currency || ''} (your level: ${w.condition} ${w.price}).`,
          url: `https://finance.yahoo.com/quote/${encodeURIComponent(w.symbol)}`,
        });
      } else keep.push({ ...w, lastPrice: p, lastCheck: ctx.now() });
    } catch (e) {
      keep.push({ ...w, lastError: String(e?.message || e), lastCheck: ctx.now() });   // keep watching; a blip is not a reason to drop it
    }
  }
  // Only write back the watches that still exist (the user may have removed one meanwhile).
  const { 'agent.watches': latest = [] } = await ctx.storage.get('agent.watches');
  const ids = new Set(latest.map((w) => w.id));
  const byId = Object.fromEntries(keep.map((w) => [w.id, w]));
  const firedIds = new Set(watches.map((w) => w.id).filter((id) => !byId[id]));
  await ctx.storage.set({ 'agent.watches': latest.filter((w) => !firedIds.has(w.id)).map((w) => (ids.has(w.id) && byId[w.id] ? byId[w.id] : w)) });
  return fired;
}

/**
 * Simulation for testing on a day the market doesn't move: runs the same checkWatches() code for one watch,
 * with a pretend price just past its level. The real watch list is not touched.
 */
export async function simulateWatch(watch, notify) {
  const fakePrice = Math.round(watch.price * (watch.condition === 'above' ? 1.005 : 0.995) * 100) / 100;
  const nowSec = Math.floor(Date.now() / 1000);
  const fakeChart = { chart: { error: null, result: [{
    meta: { symbol: watch.symbol, currency: watch.currency || 'USD', longName: watch.name || watch.symbol, gmtoffset: 0, regularMarketPrice: fakePrice, regularMarketTime: nowSec },
    timestamp: [nowSec - 86400, nowSec], indicators: { quote: [{ close: [watch.lastPrice ?? watch.price, fakePrice] }] } }] } };
  const mem = { 'agent.watches': [watch] };
  const ctx = {
    fetch: async () => new Response(JSON.stringify(fakeChart), { status: 200, headers: { 'content-type': 'application/json' } }),
    now: () => Date.now(),
    storage: { get: async (k) => ({ [k]: mem[k] }), set: async (o) => Object.assign(mem, o) },
  };
  return checkWatches(ctx, (n) => notify({ ...n, title: `🧪 Test: ${n.title}`, message: `${n.message} (simulated price, not real)` }));
}
