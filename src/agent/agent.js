// The Stock Agent page: asks the question, runs the loop, and shows every step of the reasoning chain.
import { paintLogos } from '../shared/face.js';
import { API_KEY, esc, safeUrl } from '../shared/view.js';
import { runAgent, toMarkdownLog, AGENT_MODEL } from './loop.js';
import { TOOLS } from './tools.js';
import { simulateWatch } from './watch.js';

const $ = (id) => document.getElementById(id);

const EXAMPLES = [
  ['📰 News ↔ price', 'Find news about Nvidia from the last 14 days and, for each news date, show how the stock moved that day.'],
  ['💵 $1,000 test', 'If I had invested $1,000 in Microsoft 30 days ago, what would it be worth today? Show the percent gain.'],
  ['⚖️ Compare', 'Compare today\'s move for Nvidia, AMD and Intel, and give me the average change.'],
  ['📉📈 Journey', 'How has Tesla done over the last year? When did it peak and start falling, and when did it bottom out and start recovering?'],
  ['🧠 Smart levels', 'Is Apple unusually low or high right now compared with how it usually moves? At what prices should I be alerted?'],
  ['🔔 Alert me', 'Alert me when Apple rises 2% above its current price.'],
  ['🧮 Math', 'What is the sum of the exponentials of the first 6 Fibonacci numbers?'],
];

const ctx = { fetch: (u, o) => fetch(u, o), now: () => Date.now(), storage: chrome.storage.local };
let controller = null;
let lastLog = null;

// ---------- tiny safe markdown (escape first; bold, bullets, links) ----------
function md(text) {
  let html = '', inList = false;
  for (const raw of esc(text).split('\n')) {
    const line = raw
      .replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, (_, t, u) => `<a href="${esc(safeUrl(u.replace(/&amp;/g, '&')))}" target="_blank" rel="noopener">${t}</a>`);
    const li = line.match(/^\s*(?:[-*•]|\d+\.)\s+(.*)/);
    if (li) { if (!inList) { html += '<ul>'; inList = true; } html += `<li>${li[1]}</li>`; continue; }
    if (inList) { html += '</ul>'; inList = false; }
    const h = line.match(/^#{1,4}\s+(.*)/);
    if (h) html += `<p><b>${h[1]}</b></p>`;
    else if (line.trim()) html += `<p>${line}</p>`;
  }
  return html + (inList ? '</ul>' : '');
}

const pretty = (v) => JSON.stringify(v, null, 2);
const sec = (ms) => `${(ms / 1000).toFixed(1)} s`;

function addStep(cls, head, bodyHtml) {
  const li = document.createElement('li');
  li.className = `step ${cls}`;
  li.innerHTML = `<div class="head"><span>${head}</span></div><div class="body">${bodyHtml}</div>`;
  $('chain').append(li);
  li.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  return li;
}

function onEvent(e) {
  if (e.type === 'llm') {
    const parts = [];
    if (e.text && !e.toolCalls.length) parts.push('<p class="muted small">Wrote the final answer (below).</p>');
    else if (e.text) parts.push(md(e.text));
    else if (e.toolCalls.length) parts.push('<p class="muted small">(went straight to a tool call)</p>');
    addStep('llm', `🧠 LLM call ${e.turn} · sent ${e.messagesSent} message${e.messagesSent === 1 ? '' : 's'} of history · ${sec(e.ms)}`, parts.join(''));
    for (const c of e.toolCalls) addStep('tool', '🔧 Tool call', `<div class="call">${esc(c.name)}(${esc(JSON.stringify(c.input))})</div>`);
    if (e.toolCalls.length) status(`Running ${e.toolCalls.map((c) => c.name).join(', ')}…`);
  } else if (e.type === 'tool') {
    const body = e.ok
      ? `<details${$('chain').querySelectorAll('.result').length < 1 ? ' open' : ''}><summary>${esc(summary(e))}</summary><pre>${esc(pretty(e.result))}</pre></details>`
      : `<div class="err-msg">${esc(e.error)}</div>`;
    addStep(`result${e.ok ? '' : ' err'}`, `📦 Result from ${esc(e.name)} · ${e.ok ? 'ok' : 'error'} · ${e.ms} ms`, body);
    status('Thinking about the results…');
  } else if (e.type === 'final') {
    addStep('final', `✅ Final answer · ${e.turns} LLM call${e.turns === 1 ? '' : 's'} · ${sec(e.ms)} · ${e.usage.input_tokens + e.usage.output_tokens} tokens`, md(e.text));
  }
}

// One line that says what a tool returned, so the chain reads well with results folded.
function summary(e) {
  const r = e.result;
  switch (e.name) {
    case 'find_ticker': return `${r.matches.length} match(es): ${r.matches.slice(0, 3).map((m) => `${m.symbol} (${m.name})`).join(', ')}`;
    case 'get_stock_price': return `${r.symbol} ${r.price} ${r.currency || ''} (${r.change_pct >= 0 ? '+' : ''}${r.change_pct}% today)`;
    case 'get_price_history': return `${r.symbol}: ${r.trading_days} trading days, ${r.period}, ${r.change_over_period_pct >= 0 ? '+' : ''}${r.change_over_period_pct}% over the period`;
    case 'search_stock_news': return `${r.results.length} headlines for "${r.query}"`;
    case 'calculate': return `${r.expression} = ${r.result}`;
    case 'analyze_trend': return `${r.symbol} ${r.period}: high ${r.highest.price} (${r.highest.date}), low ${r.lowest.price} (${r.lowest.date}), ${r.turning_points.length} turning points`;
    case 'get_smart_levels': return `${r.symbol} ${r.price}: low level ${r.low_threshold}, high level ${r.high_threshold}, ${r.signals_now.length} signal(s) now`;
    case 'watch_price': return `Watching ${r.symbol}: notify when ${r.condition} ${r.price} (now ${r.current_price})`;
    default: return 'Show result';
  }
}

function status(msg, spin = true) { $('status').innerHTML = msg ? `${spin ? '<span class="spinner"></span>' : ''}${esc(msg)}` : ''; }

async function ask(question) {
  const { [API_KEY]: apiKey } = await chrome.storage.local.get(API_KEY);
  if (!apiKey) { $('nokey').hidden = false; return; }
  controller = new AbortController();
  $('chain-card').hidden = false;
  $('chain').innerHTML = '';
  $('go').disabled = true; $('stop').hidden = false;
  $('copy').disabled = $('download').disabled = true;
  addStep('query', '❓ Query', md(question));
  status('Asking the LLM…');
  const events = [];
  try {
    await runAgent({ question, apiKey, ctx, signal: controller.signal, onEvent: (e) => { events.push(e); onEvent(e); if (e.type === 'llm') status(e.toolCalls.length ? 'Running tools…' : 'Writing the answer…'); } });
    status('');
  } catch (e) {
    addStep('error', '⚠️ Stopped', esc(e?.name === 'AbortError' ? 'You stopped the agent.' : e?.message || String(e)));
    status('');
  } finally {
    $('go').disabled = false; $('stop').hidden = true; controller = null;
  }
  lastLog = toMarkdownLog({ question, events, model: AGENT_MODEL });
  $('copy').disabled = $('download').disabled = false;
  const { 'agent.logs': logs = [] } = await chrome.storage.local.get('agent.logs');
  await chrome.storage.local.set({ 'agent.logs': [{ at: Date.now(), question, md: lastLog }, ...logs].slice(0, 10) });
}

function download(text, question, at = Date.now()) {
  const slug = question.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'run';
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'text/markdown' }));
  a.download = `agent-log-${new Date(at).toISOString().slice(0, 10)}-${slug}.md`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// ---------- watches and saved logs ----------
async function renderLists() {
  const { 'agent.watches': watches = [], 'agent.logs': logs = [] } = await chrome.storage.local.get(['agent.watches', 'agent.logs']);
  $('watches').innerHTML = watches.length ? watches.map((w) => `<li><span><b>${esc(w.symbol)}</b> · notify when ${esc(w.condition)} ${esc(w.price)} ${esc(w.currency || '')}
    <span class="small muted">· last ${esc(w.lastPrice ?? '–')}${w.lastCheck ? `, checked ${new Date(w.lastCheck).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}` : ''}${w.lastError ? ` · ⚠️ ${esc(w.lastError)}` : ''}</span></span>
    <span class="buttons"><button class="btn sm" data-simulate="${esc(w.id)}" title="Pretend the price crossed the level and show the real notification. The watch stays.">🧪 Test</button>
    <button class="btn sm danger" data-unwatch="${esc(w.id)}" aria-label="Remove watch on ${esc(w.symbol)}">Remove</button></span></li>`).join('')
    : '<li class="empty">No price watches. Try “Alert me when Apple rises 2% above its current price.”</li>';
  $('logs').innerHTML = logs.length ? logs.map((l, i) => `<li><span>${esc(l.question)} <span class="small muted">· ${new Date(l.at).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</span></span>
    <button class="btn sm" data-log="${i}">Download</button></li>`).join('')
    : '<li class="empty">No runs yet.</li>';
}

document.addEventListener('click', async (ev) => {
  const un = ev.target.closest('[data-unwatch]');
  if (un) {
    const { 'agent.watches': w = [] } = await chrome.storage.local.get('agent.watches');
    await chrome.storage.local.set({ 'agent.watches': w.filter((x) => x.id !== un.dataset.unwatch) });
  }
  const sim = ev.target.closest('[data-simulate]');
  if (sim) {
    sim.disabled = true;
    let r = await chrome.runtime.sendMessage({ type: 'simulateWatch', id: sim.dataset.simulate }).catch((e) => ({ ok: false, error: e.message }));
    // If the background script is an older copy (extension not reloaded yet), run the same test from this page.
    if (!r?.ok || !r.fired) r = await simulateHere(sim.dataset.simulate).catch((e) => ({ ok: false, error: e.message }));
    sim.textContent = r?.ok && r.fired ? 'Sent ✓' : 'Failed';
    $('watch-msg').textContent = r?.ok && r.fired
      ? 'Test notification sent. If you don\'t see it, allow notifications for Google Chrome in System Settings → Notifications, and check Focus / Do Not Disturb.'
      : `The test didn't work: ${r?.error || 'unknown error'}`;
    setTimeout(() => { sim.textContent = '🧪 Test'; sim.disabled = false; }, 2500);
  }
  const lg = ev.target.closest('[data-log]');
  if (lg) {
    const { 'agent.logs': logs = [] } = await chrome.storage.local.get('agent.logs');
    const l = logs[Number(lg.dataset.log)];
    if (l) download(l.md, l.question, l.at);
  }
});

async function simulateHere(id) {
  const { 'agent.watches': w = [] } = await chrome.storage.local.get('agent.watches');
  const watch = w.find((x) => x.id === id);
  if (!watch) return { ok: false, error: 'That watch no longer exists.' };
  const level = await new Promise((res) => chrome.notifications.getPermissionLevel(res));
  if (level !== 'granted') return { ok: false, error: 'Chrome notifications are turned off for AI Boop.' };
  const fired = await simulateWatch(watch, async (n) => {
    const nid = `watch-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    await chrome.storage.session.set({ [`notif:${nid}`]: n.url }).catch(() => {});
    await new Promise((res, rej) => chrome.notifications.create(nid, { type: 'basic', iconUrl: chrome.runtime.getURL('icons/icon128.png'), title: n.title, message: n.message, contextMessage: 'AI Boop · price watch', priority: 2, requireInteraction: true }, () => (chrome.runtime.lastError ? rej(new Error(chrome.runtime.lastError.message)) : res())));
  });
  return { ok: true, fired };
}

// ---------- wiring ----------
$('examples').innerHTML = EXAMPLES.map(([label, q], i) => `<button type="button" class="chip" data-ex="${i}" title="${esc(q)}">${esc(label)}</button>`).join('');
$('examples').addEventListener('click', (e) => { const b = e.target.closest('[data-ex]'); if (b) { $('q').value = EXAMPLES[b.dataset.ex][1]; $('q').focus(); } });
$('toolnames').innerHTML = TOOLS.map((t) => `<code title="${esc(t.description)}">${esc(t.name)}</code>`).join(' ');
$('model').textContent = `Model: Claude Haiku (${AGENT_MODEL})`;
$('form').addEventListener('submit', (e) => { e.preventDefault(); const q = $('q').value.trim(); if (q && !controller) ask(q); });
$('q').addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) $('form').requestSubmit(); });
$('stop').addEventListener('click', () => controller?.abort());
$('copy').addEventListener('click', async () => {
  $('copy').textContent = await navigator.clipboard.writeText(lastLog).then(() => 'Copied ✓', () => 'Couldn\'t copy');
  setTimeout(() => { $('copy').textContent = 'Copy log'; }, 1500);
});
$('download').addEventListener('click', () => download(lastLog, $('q').value.trim()));
$('checknow').addEventListener('click', async () => { $('checknow').disabled = true; await chrome.runtime.sendMessage({ type: 'checkWatches' }).catch(() => {}); $('checknow').disabled = false; renderLists(); });
chrome.storage.onChanged.addListener((c, area) => {
  if (area !== 'local') return;
  if (c['agent.watches'] || c['agent.logs']) renderLists();
  if (c[API_KEY]?.newValue) $('nokey').hidden = true;
});
chrome.storage.local.get(API_KEY).then((d) => { $('nokey').hidden = !!d[API_KEY]; });
renderLists();
paintLogos('curious');
