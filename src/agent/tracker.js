// Stock Tracker tab: your companies, live (delayed) prices, a 6-month / 1-year chart, highs and lows,
// and the turning points of the journey. Uses the same data functions as the agent's tools.
import { esc } from '../shared/view.js';
import { fetchChart, getQuote, runTool } from './tools.js';
import { analyzeTrend, describeLegs } from './trend.js';
import { computeLevels, evaluateSignals } from './signals.js';

const $ = (id) => document.getElementById(id);
const ctx = { fetch: (u, o) => fetch(u, o), now: () => Date.now(), storage: chrome.storage.local };
const KEY = 'stocks.watchlist';
const DEFAULT = [
  { symbol: 'NVDA', name: 'NVIDIA' }, { symbol: 'MSFT', name: 'Microsoft' }, { symbol: 'AAPL', name: 'Apple' },
  { symbol: 'GOOGL', name: 'Alphabet (Google)' }, { symbol: 'AMZN', name: 'Amazon' }, { symbol: 'META', name: 'Meta Platforms' },
  { symbol: 'TSLA', name: 'Tesla' }, { symbol: 'AMD', name: 'AMD' },
];

const state = { list: [], quotes: {}, selected: null, range: '1y', swing: 8, chartCache: {} };

const money = (x, cur = 'USD') => (x == null ? '–' : new Intl.NumberFormat('en-US', { style: 'currency', currency: cur || 'USD', maximumFractionDigits: 2 }).format(x));
const signed = (x) => (x == null ? '' : `${x > 0 ? '+' : ''}${x}%`);
const cls = (x) => (x > 0 ? 'up' : x < 0 ? 'down' : '');
const fmtDate = (iso, opts = { month: 'short', day: 'numeric', year: 'numeric' }) => new Date(iso + 'T12:00:00Z').toLocaleDateString('en-US', { ...opts, timeZone: 'UTC' });

// ---------- tabs ----------
function showTab(name) {
  for (const t of ['tracker', 'agent']) {
    $(`tab-${t}`).hidden = t !== name;
    $(`tab-btn-${t}`).setAttribute('aria-selected', String(t === name));
  }
  if (name === 'tracker' && state.selected) renderChart();
  try { localStorage.setItem('stocks.tab', name); } catch { /* storage can be unavailable */ }
}
$('tab-btn-tracker').addEventListener('click', () => showTab('tracker'));
$('tab-btn-agent').addEventListener('click', () => showTab('agent'));

// ---------- watchlist ----------
async function loadList() {
  const { [KEY]: list } = await chrome.storage.local.get(KEY);
  state.list = Array.isArray(list) && list.length ? list : DEFAULT;
}
const saveList = () => chrome.storage.local.set({ [KEY]: state.list });

function renderList() {
  $('watchlist').innerHTML = state.list.map((s) => {
    const q = state.quotes[s.symbol];
    const px = q?.error ? '<span class="small muted">no data</span>' : q ? `${esc(money(q.price, q.currency))} <span class="chg ${cls(q.change_pct)}">${esc(signed(q.change_pct))}</span>` : '<span class="small muted">…</span>';
    return `<div class="wlitem" role="option" tabindex="0" data-sym="${esc(s.symbol)}" aria-selected="${s.symbol === state.selected}">
      <div class="sym">${esc(s.symbol)}</div><div class="nm">${esc(q?.name || s.name || '')}</div><div class="px">${px}</div>
      <button class="x" data-remove="${esc(s.symbol)}" aria-label="Stop tracking ${esc(s.symbol)}" title="Remove">×</button></div>`;
  }).join('') || '<p class="small muted">No companies yet. Add one below.</p>';
}

async function refreshQuotes() {
  await Promise.all(state.list.map(async (s) => {
    try { state.quotes[s.symbol] = await getQuote(ctx, s.symbol); }
    catch (e) { state.quotes[s.symbol] = { error: e.message }; }
  }));
  $('wl-updated').textContent = `Prices updated ${new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })} · refresh every minute`;
  renderList();
  if (state.selected) renderHeader();
}

$('watchlist').addEventListener('click', async (e) => {
  const rm = e.target.closest('[data-remove]');
  if (rm) {
    e.stopPropagation();
    state.list = state.list.filter((s) => s.symbol !== rm.dataset.remove);
    await saveList();
    if (state.selected === rm.dataset.remove) select(state.list[0]?.symbol || null);
    renderList();
    return;
  }
  const it = e.target.closest('[data-sym]');
  if (it) select(it.dataset.sym);
});
$('watchlist').addEventListener('keydown', (e) => {
  const it = e.target.closest('[data-sym]');
  if (it && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); select(it.dataset.sym); }
});

// Add a company: search by name or ticker.
$('add-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const q = $('add-q').value.trim();
  if (!q) return;
  const box = $('add-results');
  box.hidden = false;
  box.innerHTML = '<li class="msg">Searching…</li>';
  const r = await runTool('find_ticker', { company: q }, ctx);
  if (!r.ok) { box.innerHTML = `<li class="msg">${esc(r.error)}</li>`; return; }
  box.innerHTML = r.result.matches.map((m) => `<li><button type="button" data-add="${esc(m.symbol)}" data-name="${esc(m.name)}"><b>${esc(m.symbol)}</b> · ${esc(m.name)} <span class="small muted">${esc(m.exchange || '')}</span></button></li>`).join('');
});
$('add-results').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-add]');
  if (!b) return;
  const sym = b.dataset.add;
  if (!state.list.some((s) => s.symbol === sym)) { state.list = [...state.list, { symbol: sym, name: b.dataset.name }]; await saveList(); }
  $('add-results').hidden = true; $('add-q').value = '';
  renderList();
  select(sym);
  try { state.quotes[sym] = await getQuote(ctx, sym); } catch (err) { state.quotes[sym] = { error: err.message }; }
  renderList(); renderHeader();
});

// ---------- detail ----------
async function select(sym) {
  state.selected = sym;
  renderList();
  if (!sym) { $('d-name').textContent = 'Pick a company'; $('d-price').textContent = '–'; $('chart').innerHTML = ''; $('stats').innerHTML = ''; $('journey').innerHTML = ''; $('smart').hidden = true; return; }
  renderHeader();
  await renderChart();
}

function renderHeader() {
  const q = state.quotes[state.selected];
  const s = state.list.find((x) => x.symbol === state.selected);
  $('d-name').textContent = `${q?.name || s?.name || state.selected} · ${state.selected}${q?.exchange ? ' · ' + q.exchange : ''}`;
  $('d-price').textContent = q && !q.error ? money(q.price, q.currency) : '–';
  $('d-change').className = `chg ${cls(q?.change)}`;
  $('d-change').textContent = q && !q.error ? `${q.change > 0 ? '+' : ''}${money(q.change, q.currency)} (${signed(q.change_pct)}) today` : '';
  $('d-asof').textContent = q?.as_of ? `As of ${new Date(q.as_of).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })} · delayed` : q?.error || '';
}

async function getBars(sym, range) {
  const k = `${sym}:${range}`, hit = state.chartCache[k];
  if (hit && Date.now() - hit.at < 5 * 60e3) return hit;
  const { meta, bars } = await fetchChart(ctx, sym, `range=${range}&interval=1d`);
  return (state.chartCache[k] = { at: Date.now(), bars, currency: meta.currency });
}

async function renderChart() {
  const sym = state.selected, range = state.range, swing = state.swing;
  const box = $('chart');
  if (!box.querySelector('svg')) box.innerHTML = '<div class="chart-msg">Loading price history…</div>';
  let data;
  try { data = await getBars(sym, range); }
  catch (e) { box.innerHTML = `<div class="chart-msg">${esc(e.message)}</div>`; $('stats').innerHTML = ''; $('journey').innerHTML = ''; return; }
  if (sym !== state.selected || range !== state.range || swing !== state.swing) return;   // a newer choice won
  const a = analyzeTrend(data.bars, swing);
  if (!a) { box.innerHTML = '<div class="chart-msg">Not enough history to chart.</div>'; return; }
  drawChart(box, data.bars, a, data.currency);
  renderStats(a, data.currency);
  renderJourney(a, data.currency);
  renderSmart(sym, data.currency);
}

// ---------- smart levels ----------
async function renderSmart(sym, cur) {
  let data;
  try { data = await getBars(sym, '2y'); } catch { $('smart').hidden = true; return; }
  if (sym !== state.selected) return;
  const L = computeLevels(data.bars);
  if (!L) { $('smart').hidden = true; return; }
  const q = state.quotes[sym];
  const price = q && !q.error ? q.price : data.bars.at(-1).close;
  const signals = evaluateSignals(L, { price, change_pct: q?.change_pct });
  const fromNow = (lvl) => { const d = Math.round(((lvl - price) / price) * 1000) / 10; return d === 0 ? 'right at it now' : `${Math.abs(d)}% ${d < 0 ? 'below' : 'above'} today's price`; };
  const tile = (k, v, sub) => `<div class="stat"><div class="k">${k}</div><div class="v">${v}</div><div class="s">${sub}</div></div>`;
  $('smart-body').innerHTML = `<div class="levels">
      ${tile('Usual pullback', `−${L.usual_pullback_pct}%`, L.estimated ? 'estimated (few swings)' : `median of ${L.pullbacks_seen} falls from a peak`)}
      ${tile('Usual rally', `+${L.usual_rally_pct}%`, L.estimated ? 'estimated (few swings)' : `median of ${L.rallies_seen} rises from a low`)}
      ${tile('Low alert level', esc(money(L.low_threshold, cur)), `usual pullback from ${esc(money(L.recent_high.price, cur))} (${esc(fmtDate(L.recent_high.date, { month: 'short', day: 'numeric' }))}) · ${fromNow(L.low_threshold)}`)}
      ${tile('High alert level', esc(money(L.high_threshold, cur)), `usual rally from ${esc(money(L.recent_low.price, cur))} (${esc(fmtDate(L.recent_low.date, { month: 'short', day: 'numeric' }))}) · ${fromNow(L.high_threshold)}`)}
      ${tile('Usual daily move', `±${L.daily_move_pct}%`, 'a day beyond 2.5× this is unusual')}
    </div>
    ${meter(L, price, cur)}
    <div class="sigs">${signals.length ? signals.map((g) => `<span class="sig ${g.direction}" title="${esc(g.detail)}">${g.direction === 'up' ? '📈' : '📉'} ${esc(g.title)}</span>`).join('') : '<span class="small muted">Nothing unusual right now: the price is inside its usual range.</span>'}</div>
    <p class="small muted note">The always-on monitor (server/ in the repository) sends a Telegram or email alert when one of these levels is reached, even when your laptop is off.</p>`;
  $('smart').hidden = false;
  addLevelLines(L, cur);
}

// Today's price on the 52-week range, with both alert levels marked.
function meter(L, price, cur) {
  const lo = Math.min(L.low_52w.price, price, L.low_threshold), hi = Math.max(L.high_52w.price, price, L.high_threshold);
  if (!(hi > lo)) return '';
  const at = (v) => Math.max(0, Math.min(100, ((v - lo) / (hi - lo)) * 100)).toFixed(1);
  return `<div class="meter" role="img" aria-label="Today's price ${esc(money(price, cur))} on the 52-week range ${esc(money(L.low_52w.price, cur))} to ${esc(money(L.high_52w.price, cur))}; low alert level ${esc(money(L.low_threshold, cur))}, high alert level ${esc(money(L.high_threshold, cur))}">
      <span class="tick low" style="left:${at(L.low_threshold)}%" title="Low alert level ${esc(money(L.low_threshold, cur))}"></span>
      <span class="tick high" style="left:${at(L.high_threshold)}%" title="High alert level ${esc(money(L.high_threshold, cur))}"></span>
      <span class="dot" style="left:${at(price)}%" title="Today ${esc(money(price, cur))}"></span></div>
    <div class="meter-labels"><span>52-week low ${esc(money(L.low_52w.price, cur))}</span><span>● today ${esc(money(price, cur))} · <span class="down">┃</span> low level · <span class="up">┃</span> high level</span><span>52-week high ${esc(money(L.high_52w.price, cur))}</span></div>`;
}

function addLevelLines(L, cur) {
  const box = $('chart'), sc = box.__scale, svg = box.querySelector('svg');
  if (!sc || !svg) return;
  svg.querySelectorAll('.lvl').forEach((n) => n.remove());
  const lines = [['low', L.low_threshold, 'low alert level'], ['high', L.high_threshold, 'high alert level']]
    .filter(([, v]) => v > sc.lo && v < sc.hi)
    .map(([k, v, label]) => `<g class="lvl ${k}"><line x1="${sc.m.l}" x2="${sc.W - sc.m.r}" y1="${sc.y(v)}" y2="${sc.y(v)}"/><text x="${sc.m.l + 4}" y="${sc.y(v) - 4}">${esc(label)} ${esc(money(v, cur))}</text></g>`).join('');
  svg.querySelector('.line').insertAdjacentHTML('beforebegin', lines);
}

function renderStats(a, cur) {
  const period = state.range === '6mo' ? '6 months' : '1 year';
  const tile = (k, v, s, c = '') => `<div class="stat"><div class="k">${k}</div><div class="v ${c}">${v}</div><div class="s">${s}</div></div>`;
  $('stats').innerHTML = [
    tile(`Change, ${period}`, esc(signed(a.change_pct)), `${esc(money(a.start.price, cur))} → ${esc(money(a.latest.price, cur))}`, cls(a.change_pct)),
    tile('Highest close', esc(money(a.highest.price, cur)), esc(fmtDate(a.highest.date))),
    tile('Lowest close', esc(money(a.lowest.price, cur)), esc(fmtDate(a.lowest.date))),
    tile('Now vs. high', esc(signed(a.below_high_pct)), a.below_high_pct === 0 ? 'at its high' : 'below the highest close', cls(a.below_high_pct)),
    tile('Now vs. low', esc(signed(a.above_low_pct)), a.above_low_pct === 0 ? 'at its low' : 'above the lowest close', cls(a.above_low_pct)),
  ].join('');
}

function renderJourney(a, cur) {
  const legs = describeLegs(a, cur);
  $('journey').innerHTML = legs.map((l) => `<li class="${l.ongoing ? 'ongoing' : ''}"><span class="ic ${l.direction === 'up' ? 'up' : 'down'}" aria-hidden="true">${l.direction === 'up' ? '▲' : '▼'}</span><span>${esc(l.text)}<span class="small muted"> · ${l.trading_days} trading days</span></span></li>`).join('')
    + (a.turning_points.length ? '' : `<li><span class="ic" aria-hidden="true">–</span><span class="small muted">No turns of ${a.swing_pct}% or more in this period. Pick “small (4%)” to see smaller swings.</span></li>`);
}

// ---------- the chart (plain SVG) ----------
function niceTicks(min, max, n = 4) {
  const raw = (max - min) / n || 1;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw);
  const out = [];
  for (let v = Math.ceil(min / step) * step; v <= max + 1e-9; v += step) out.push(+v.toFixed(10));
  return out;
}

function drawChart(box, bars, a, cur) {
  const W = Math.max(320, box.clientWidth), H = box.clientHeight || 320;
  const m = { t: 30, r: 64, b: 26, l: 6 };
  const closes = bars.map((b) => b.close);
  let lo = Math.min(...closes), hi = Math.max(...closes);
  const pad = (hi - lo) * 0.08 || hi * 0.05;
  lo -= pad; hi += pad;
  const x = (i) => m.l + (i / (bars.length - 1)) * (W - m.l - m.r);
  const y = (v) => m.t + (1 - (v - lo) / (hi - lo)) * (H - m.t - m.b);
  const ticks = niceTicks(lo, hi);
  const shortMoney = (v) => new Intl.NumberFormat('en-US', { style: 'currency', currency: cur || 'USD', maximumFractionDigits: v >= 1000 ? 0 : 2 }).format(v);

  // Month labels at the first trading day of each month (every other month when narrow or a full year).
  const months = [];
  bars.forEach((b, i) => { if (i === 0 || b.date.slice(0, 7) !== bars[i - 1].date.slice(0, 7)) months.push(i); });
  const every = W < 640 || months.length > 8 ? 2 : 1;
  const xLabels = months.filter((_, k) => every === 1 || k % 2 === 1).filter((i) => x(i) > m.l + 18 && x(i) < W - m.r - 18);

  const line = bars.map((b, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(b.close).toFixed(1)}`).join('');
  const area = `${line}L${x(bars.length - 1).toFixed(1)},${H - m.b}L${x(0).toFixed(1)},${H - m.b}Z`;
  const idx = (date) => bars.findIndex((b) => b.date === date);

  const pivots = a.turning_points.map((p) => { const i = idx(p.date); return `<circle class="pivot ${p.type}" cx="${x(i)}" cy="${y(p.price)}" r="5"><title>${p.type === 'peak' ? 'Peak' : 'Low'}: ${money(p.price, cur)} on ${fmtDate(p.date)}</title></circle>`; }).join('');

  // Labels for the highest and lowest close, kept inside the plot.
  const tag = (date, price, label, above) => {
    const i = idx(date), cx = x(i), cy = y(price);
    const text = `${label} ${shortMoney(price)} · ${fmtDate(date, { month: 'short', day: 'numeric' })}`;
    const w = text.length * 6.4 + 14, h = 20;
    const tx = Math.min(Math.max(cx - w / 2, m.l), W - m.r - w);
    const ty = above ? Math.max(cy - h - 10, 2) : Math.min(cy + 10, H - m.b - h);
    return `<g class="tag"><rect x="${tx}" y="${ty}" width="${w}" height="${h}" rx="6"/><text x="${tx + 7}" y="${ty + 14}">${esc(text)}</text></g>`;
  };

  box.innerHTML = `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" aria-hidden="true">
    <g class="grid">${ticks.map((t) => `<line x1="${m.l}" x2="${W - m.r}" y1="${y(t)}" y2="${y(t)}"/>`).join('')}</g>
    <g class="axis">${ticks.map((t) => `<text x="${W - m.r + 8}" y="${y(t) + 4}">${esc(shortMoney(t))}</text>`).join('')}
      ${xLabels.map((i) => `<text x="${x(i)}" y="${H - 6}" text-anchor="middle">${esc(fmtDate(bars[i].date, { month: 'short', ...(i === months[0] || bars[i].date.slice(5, 7) === '01' ? { year: '2-digit' } : {}) }))}</text>`).join('')}</g>
    <path class="area" d="${area}"/><path class="line" d="${line}"/>
    ${pivots}
    ${tag(a.highest.date, a.highest.price, '▲ High', true)}${tag(a.lowest.date, a.lowest.price, '▼ Low', false)}
    <g class="cross" visibility="hidden"><line y1="${m.t}" y2="${H - m.b}"/><circle r="5"/></g>
    <rect class="hit" x="${m.l}" y="0" width="${W - m.l - m.r}" height="${H}" fill="transparent"/>
  </svg><div class="tip" hidden></div>`;
  box.__scale = { x, y, m, W, H, lo, hi };
  box.setAttribute('aria-label', `${state.selected} price over ${state.range === '6mo' ? '6 months' : '1 year'}: from ${money(a.start.price, cur)} to ${money(a.latest.price, cur)}, high ${money(a.highest.price, cur)} on ${fmtDate(a.highest.date)}, low ${money(a.lowest.price, cur)} on ${fmtDate(a.lowest.date)}.`);

  // Crosshair + tooltip.
  const svg = box.querySelector('svg'), cross = svg.querySelector('.cross'), tip = box.querySelector('.tip');
  const move = (ev) => {
    const rect = svg.getBoundingClientRect();
    const px = ((ev.clientX - rect.left) / rect.width) * W;
    const i = Math.round(((px - m.l) / (W - m.l - m.r)) * (bars.length - 1));
    if (i < 0 || i >= bars.length) return;
    const b = bars[i], cx = x(i), cy = y(b.close);
    cross.setAttribute('visibility', 'visible');
    cross.querySelector('line').setAttribute('x1', cx); cross.querySelector('line').setAttribute('x2', cx);
    cross.querySelector('circle').setAttribute('cx', cx); cross.querySelector('circle').setAttribute('cy', cy);
    const vs = Math.round(((b.close - bars[0].close) / bars[0].close) * 10000) / 100;
    tip.hidden = false;
    tip.innerHTML = `<b>${esc(fmtDate(b.date, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }))}</b><br>Close ${esc(money(b.close, cur))}<br><span class="${cls(vs)}">${esc(signed(vs))}</span> since ${esc(fmtDate(bars[0].date, { month: 'short', day: 'numeric' }))}`;
    const left = (cx / W) * rect.width;
    tip.style.left = `${Math.min(Math.max(left + 12, 0), rect.width - tip.offsetWidth)}px`;
    tip.style.top = `${Math.max((cy / H) * rect.height - tip.offsetHeight - 12, 0)}px`;
  };
  svg.addEventListener('pointermove', move);
  svg.addEventListener('pointerleave', () => { cross.setAttribute('visibility', 'hidden'); tip.hidden = true; });
}

// ---------- controls ----------
document.querySelectorAll('[data-range]').forEach((b) => b.addEventListener('click', () => {
  state.range = b.dataset.range;
  document.querySelectorAll('[data-range]').forEach((x) => x.setAttribute('aria-checked', String(x === b)));
  if (state.selected) renderChart();
}));
$('swing').addEventListener('change', () => { state.swing = Number($('swing').value); if (state.selected) renderChart(); });
let resizeT;
addEventListener('resize', () => { clearTimeout(resizeT); resizeT = setTimeout(() => { if (state.selected && !$('tab-tracker').hidden) renderChart(); }, 150); });

// ---------- start ----------
(async () => {
  let tab = 'tracker';
  try { tab = localStorage.getItem('stocks.tab') || 'tracker'; } catch { /* ignore */ }
  if (location.hash === '#agent') tab = 'agent';
  showTab(tab);
  await loadList();
  renderList();
  select(state.list[0]?.symbol || null);
  await refreshQuotes();
  setInterval(() => { if (!document.hidden) refreshQuotes(); }, 60e3);
})();
