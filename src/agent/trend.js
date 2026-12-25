// Trend analysis for a series of daily closes: highest and lowest points, and the turning points where
// the stock peaked and started falling, or bottomed out and started rising (a "zigzag" with a % threshold).
// Pure function, shared by the Tracker page and the agent's analyze_trend tool.

const r2 = (x) => Math.round(x * 100) / 100;
const pct = (a, b) => r2(((b - a) / a) * 100);

/**
 * bars: [{ date: 'YYYY-MM-DD', close }] oldest first.
 * swingPct: how big a move (in %) counts as a real turn. Smaller = more turning points.
 */
export function analyzeTrend(bars, swingPct = 8) {
  const pts = bars.filter((b) => Number.isFinite(b.close));
  if (pts.length < 2) return null;
  const t = swingPct / 100;
  const at = (i) => ({ date: pts[i].date, price: r2(pts[i].close), index: i });

  // Zigzag: a peak is confirmed once the price falls swingPct below it; a trough once it rises swingPct above it.
  const pivots = [];
  let trend = null, hi = 0, lo = 0;
  for (let i = 1; i < pts.length; i++) {
    const c = pts[i].close;
    if (trend === null) {
      if (c > pts[hi].close) hi = i;
      if (c < pts[lo].close) lo = i;
      if (c >= pts[lo].close * (1 + t) && lo < i) { if (lo > 0) pivots.push({ type: 'trough', ...at(lo) }); trend = 'up'; hi = i; }
      else if (c <= pts[hi].close * (1 - t) && hi < i) { if (hi > 0) pivots.push({ type: 'peak', ...at(hi) }); trend = 'down'; lo = i; }
    } else if (trend === 'up') {
      if (c >= pts[hi].close) hi = i;
      else if (c <= pts[hi].close * (1 - t)) { pivots.push({ type: 'peak', ...at(hi) }); trend = 'down'; lo = i; }
    } else {
      if (c <= pts[lo].close) lo = i;
      else if (c >= pts[lo].close * (1 + t)) { pivots.push({ type: 'trough', ...at(lo) }); trend = 'up'; hi = i; }
    }
  }

  // The journey as legs: start → turning points → today. The last leg is still going on.
  const stops = [at(0), ...pivots, at(pts.length - 1)].filter((p, i, a) => i === 0 || p.index !== a[i - 1].index);
  const legs = [];
  for (let i = 1; i < stops.length; i++) {
    const a = stops[i - 1], b = stops[i];
    legs.push({ direction: b.price >= a.price ? 'up' : 'down', from: { date: a.date, price: a.price }, to: { date: b.date, price: b.price }, change_pct: pct(a.price, b.price), trading_days: b.index - a.index, ongoing: i === stops.length - 1 });
  }

  let hiI = 0, loI = 0;
  pts.forEach((p, i) => { if (p.close > pts[hiI].close) hiI = i; if (p.close < pts[loI].close) loI = i; });
  const first = pts[0].close, last = pts.at(-1).close;
  return {
    start: { date: pts[0].date, price: r2(first) },
    latest: { date: pts.at(-1).date, price: r2(last) },
    change_pct: pct(first, last),
    highest: { date: pts[hiI].date, price: r2(pts[hiI].close) },
    lowest: { date: pts[loI].date, price: r2(pts[loI].close) },
    below_high_pct: pct(pts[hiI].close, last),     // negative: how far today is under the high
    above_low_pct: pct(pts[loI].close, last),      // positive: how far today is over the low
    swing_pct: swingPct,
    turning_points: pivots.map(({ index, ...p }) => p),
    legs,
    current_direction: legs.at(-1)?.direction ?? null,
  };
}

/** One plain-English line per leg, e.g. "Rose 34% from $100 (Jan 3) to a peak of $134 (Mar 8)". */
export function describeLegs(a, currency = 'USD') {
  if (!a) return [];
  const money = (x) => new Intl.NumberFormat('en-US', { style: 'currency', currency: currency || 'USD', maximumFractionDigits: 2 }).format(x);
  const d = (iso) => new Date(iso + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
  return a.legs.map((l) => {
    const verb = l.direction === 'up' ? 'Rose' : 'Fell';
    const end = l.ongoing ? `to ${money(l.to.price)}, the latest close (${d(l.to.date)})` : `to a ${l.direction === 'up' ? 'peak' : 'low'} of ${money(l.to.price)} (${d(l.to.date)})`;
    return { ...l, text: `${verb} ${Math.abs(l.change_pct)}% from ${money(l.from.price)} (${d(l.from.date)}) ${end}` };
  });
}
