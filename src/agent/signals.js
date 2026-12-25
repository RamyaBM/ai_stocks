// "Smart levels": thresholds learned from each company's own history instead of a fixed price.
//   - its usual pullback: the median size of its falls from a peak (2 years of daily closes)
//   - its usual rally: the median size of its rises from a low
//   - its 52-week high and low
//   - its usual daily move (volatility), to spot an unusually big day for THIS stock
// evaluateSignals() turns those into alerts. Pure functions: used by the Tracker, the agent and the monitor.
import { analyzeTrend } from './trend.js';

const r2 = (x) => Math.round(x * 100) / 100;
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

/** bars: daily closes, oldest first, ideally ~2 years. Returns the learned levels, or null if too little history. */
export function computeLevels(bars, { swingPct = 5 } = {}) {
  const pts = bars.filter((b) => Number.isFinite(b.close));
  if (pts.length < 60) return null;
  const a = analyzeTrend(pts, swingPct);
  const done = a.legs.filter((l) => !l.ongoing);
  const drops = done.filter((l) => l.direction === 'down').map((l) => -l.change_pct);
  const rises = done.filter((l) => l.direction === 'up').map((l) => l.change_pct);
  const estimated = drops.length < 2 || rises.length < 2;

  // Daily volatility: standard deviation of daily % changes over the last ~3 months.
  const recent = pts.slice(-64);
  const rets = recent.slice(1).map((b, i) => ((b.close - recent[i].close) / recent[i].close) * 100);
  const mean = rets.reduce((s, x) => s + x, 0) / rets.length;
  const dailyVol = Math.sqrt(rets.reduce((s, x) => s + (x - mean) ** 2, 0) / rets.length);

  const typicalDrop = drops.length >= 2 ? median(drops) : Math.max(swingPct * 1.5, dailyVol * 4);
  const typicalRise = rises.length >= 2 ? median(rises) : Math.max(swingPct * 1.5, dailyVol * 4);

  // Reference points for the move in progress: the high since the last low, and the low since the last high.
  const lastTrough = [...a.turning_points].reverse().find((p) => p.type === 'trough');
  const lastPeak = [...a.turning_points].reverse().find((p) => p.type === 'peak');
  const since = (date) => pts.filter((b) => !date || b.date >= date);
  const maxBar = (arr) => arr.reduce((m, b) => (b.close > m.close ? b : m), arr[0]);
  const minBar = (arr) => arr.reduce((m, b) => (b.close < m.close ? b : m), arr[0]);
  const refHigh = maxBar(since(lastTrough?.date));
  const refLow = minBar(since(lastPeak?.date));

  const year = pts.slice(-252);
  const hi52 = maxBar(year), lo52 = minBar(year);
  return {
    as_of: pts.at(-1).date,
    history_days: pts.length,
    usual_pullback_pct: r2(typicalDrop),
    usual_rally_pct: r2(typicalRise),
    pullbacks_seen: drops.length,
    rallies_seen: rises.length,
    estimated,                                   // true when there weren't enough swings to learn from
    daily_move_pct: r2(dailyVol),
    recent_high: { date: refHigh.date, price: r2(refHigh.close) },
    recent_low: { date: refLow.date, price: r2(refLow.close) },
    low_threshold: r2(refHigh.close * (1 - typicalDrop / 100)),   // "has fallen as much as it usually does"
    high_threshold: r2(refLow.close * (1 + typicalRise / 100)),   // "has risen as much as it usually does"
    high_52w: { date: hi52.date, price: r2(hi52.close) },
    low_52w: { date: lo52.date, price: r2(lo52.close) },
  };
}

/**
 * Checks the latest price against the levels. Returns a list of signals (empty = nothing unusual).
 * quote: { price, change_pct }. Each signal: { id, direction: 'up'|'down', title, detail }.
 */
export function evaluateSignals(levels, quote) {
  if (!levels || !Number.isFinite(quote?.price)) return [];
  const p = quote.price, out = [];
  const pctFrom = (ref) => r2(((p - ref) / ref) * 100);
  const L = levels;

  if (p <= L.low_threshold) {
    out.push({ id: 'pullback', direction: 'down', title: 'Usual pullback reached',
      detail: `Down ${Math.abs(pctFrom(L.recent_high.price))}% from its recent high of ${L.recent_high.price} (${L.recent_high.date}). Its usual pullback is ${L.usual_pullback_pct}%${L.estimated ? ' (estimated)' : ` (median of ${L.pullbacks_seen} pullbacks in ${Math.round(L.history_days / 252 * 10) / 10} years)`}.` });
  }
  if (p >= L.high_threshold) {
    out.push({ id: 'rally', direction: 'up', title: 'Usual rally reached',
      detail: `Up ${pctFrom(L.recent_low.price)}% from its recent low of ${L.recent_low.price} (${L.recent_low.date}). Its usual rally is ${L.usual_rally_pct}%${L.estimated ? ' (estimated)' : ` (median of ${L.rallies_seen} rallies)`}.` });
  }
  if (p < L.low_52w.price) out.push({ id: 'low52', direction: 'down', title: 'New 52-week low', detail: `Below its 52-week low of ${L.low_52w.price} (${L.low_52w.date}).` });
  else if (p <= L.low_52w.price * 1.02) out.push({ id: 'low52', direction: 'down', title: 'Near its 52-week low', detail: `Within 2% of its 52-week low of ${L.low_52w.price} (${L.low_52w.date}).` });
  if (p > L.high_52w.price) out.push({ id: 'high52', direction: 'up', title: 'New 52-week high', detail: `Above its 52-week high of ${L.high_52w.price} (${L.high_52w.date}).` });
  else if (p >= L.high_52w.price * 0.98) out.push({ id: 'high52', direction: 'up', title: 'Near its 52-week high', detail: `Within 2% of its 52-week high of ${L.high_52w.price} (${L.high_52w.date}).` });

  const big = Math.max(2, 2.5 * L.daily_move_pct);
  if (Number.isFinite(quote.change_pct) && Math.abs(quote.change_pct) >= big) {
    out.push({ id: 'bigday', direction: quote.change_pct > 0 ? 'up' : 'down', title: `Unusually big ${quote.change_pct > 0 ? 'rise' : 'drop'} today`,
      detail: `${quote.change_pct > 0 ? '+' : ''}${quote.change_pct}% today; it usually moves about ${L.daily_move_pct}% a day.` });
  }
  return out;
}

/** Where the price sits between the two smart thresholds, for display: 0 = at the low one, 100 = at the high one. */
export function positionBetween(levels, price) {
  const span = levels.high_threshold - levels.low_threshold;
  if (!(span > 0)) return null;
  return Math.max(0, Math.min(100, Math.round(((price - levels.low_threshold) / span) * 100)));
}
