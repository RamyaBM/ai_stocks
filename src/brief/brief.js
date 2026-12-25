import { paintLogos } from '../shared/face.js';
import { icon } from '../shared/icons.js';
import { CATEGORIES, CATEGORY_ORDER } from '../shared/config.js';
import { API_KEY, esc, safeUrl, sortKey, visibleItems } from '../shared/view.js';
import { summarizeDay, digestText, quickSummary } from './summarize.js';

const $ = (id) => document.getElementById(id);
const ORDER = CATEGORY_ORDER;

let dayOffset = '24h';
let dayItems = [];
let lastSummary = null;
let run = 0;            // id of the latest summary run; switching the day makes older runs irrelevant
let busy = false;

function dayRange(offset) {
  if (offset === '24h') return [Date.now() - 86400e3, Date.now() + 60e3];
  const start = new Date(); start.setHours(0, 0, 0, 0); start.setDate(start.getDate() - offset);
  const end = new Date(start); end.setDate(end.getDate() + 1);
  return [start.getTime(), end.getTime()];
}

async function load() {
  const d = await chrome.storage.local.get(['items', 'settings', 'feedback.hidden']);
  const settings = d.settings || {};
  const [from, to] = dayRange(dayOffset);
  // An item belongs to the day it was published — or, for "trending now" items, the day we first saw it.
  // An outage that is still going on belongs to today, whenever it began.
  dayItems = visibleItems(d.items, settings, d['feedback.hidden'])
    .filter((i) => { const t = sortKey(i); return (t >= from && t < to) || (i.status === 'active' && dayOffset !== 1); })
    .sort((a, b) => sortKey(b) - sortKey(a));

  const date = new Date(from);
  const label = { '24h': 'The last 24 hours in AI', 0: 'Today in AI', 1: 'Yesterday in AI' }[dayOffset];
  $('date').textContent = dayOffset === '24h' ? label : `${label} · ${date.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' })}`;
  document.title = `AI Boop · ${label}`;

  const count = (c) => dayItems.filter((i) => i.category === c).length;
  $('tiles').innerHTML = [
    `<div class="tile"><div class="num">${dayItems.length}</div><div class="cap">total updates</div></div>`,
    ...ORDER.map((c) => `<div class="tile"><div class="num">${count(c)}</div><div class="cap">${icon(c)} ${CATEGORIES[c].label}</div></div>`),
  ].join('');

  $('sections').innerHTML = dayItems.length ? ORDER.map((c) => {
    const list = dayItems.filter((i) => i.category === c);
    if (!list.length) return '';
    return `<section class="sec"><h2>${icon(c)} ${CATEGORIES[c].label}<span class="pill">${list.length}</span></h2><ol>${list.map((i) => `
      <li><a href="${esc(safeUrl(i.url))}" target="_blank" rel="noopener">
        <div class="t">${esc(i.title)} ${i.status === 'active' ? '<span class="pill live">LIVE</span>' : i.status === 'resolved' ? '<span class="pill ok">Resolved</span>' : ''}</div>
        <div class="m">${esc(i.source)} · ${new Date(sortKey(i)).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}${i.meta ? ' · ' + esc(i.meta) : ''}${i.alsoOn?.length ? ' · also on ' + esc(i.alsoOn.join(', ')) : ''}</div>
      </a></li>`).join('')}</ol></section>`;
  }).join('') : `<div class="card empty muted">No updates stored for this day yet. AI Boop keeps the last 7 days while your browser is open.</div>`;

  $('summarize').disabled = busy || !dayItems.length;
}

// Tiny, safe markdown → HTML (headings, bullets, bold). Input is escaped first.
function md(text) {
  const lines = esc(text).split('\n');
  let html = '', inList = false;
  for (const raw of lines) {
    const line = raw.replace(/\*\*(.+?)\*\*/g, '<b>$1</b>');
    const li = line.match(/^\s*(?:[-*•]|\d+\.)\s+(.*)/);
    if (li) { if (!inList) { html += '<ul>'; inList = true; } html += `<li>${li[1]}</li>`; continue; }
    if (inList) { html += '</ul>'; inList = false; }
    const h = line.match(/^#{1,4}\s+(.*)/);
    if (h) html += `<h3>${h[1]}</h3>`;
    else if (line.trim()) html += `<p>${line}</p>`;
  }
  return html + (inList ? '</ul>' : '');
}

$('summarize').addEventListener('click', async () => {
  const id = ++run, items = dayItems;      // the list can change while the model is writing
  const current = () => id === run;
  busy = true;
  $('summarize').disabled = true;
  document.querySelectorAll('[data-vote]').forEach((x) => x.classList.remove('voted'));
  $('sum-out').hidden = true;
  $('sum-feedback').hidden = true;
  $('sum-status').innerHTML = '<span class="spinner"></span>Reading the whole day…';
  try {
    const { settings = {}, [API_KEY]: claudeApiKey } = await chrome.storage.local.get(['settings', API_KEY]);
    const status = (msg) => { if (current()) $('sum-status').innerHTML = `<span class="spinner"></span>${esc(msg)}`; };
    // Streaming: paint the brief while it is still arriving.
    const partial = (text, attempt) => {
      if (!current() || !text) return;
      $('sum-out').innerHTML = md(text) + '<span class="cursor" aria-hidden="true"></span>';
      $('sum-out').hidden = false;
      $('sum-out').setAttribute('aria-busy', 'true');
      status(attempt > 1 ? 'Fixing the format (retry)…' : 'Writing…');
    };
    const res = await summarizeDay(items, { ...settings, claudeApiKey }, status, partial);
    if (!current()) return;
    lastSummary = res.text;
    const checks = res.json
      ? ` · <span class="valid">✓ valid JSON${res.attempts > 1 ? ' after 1 retry' : ''}</span> · ${(res.latencyMs / 1000).toFixed(1)} s`
      : '';
    const jsonView = res.json
      ? `<details class="json small"><summary>View JSON</summary><pre>${esc(JSON.stringify(res.json, null, 2))}</pre></details>`
      : '';
    $('sum-out').removeAttribute('aria-busy');
    $('sum-out').innerHTML = md(res.text) + `<div class="engine small muted">Summarized by ${esc(res.engine)} · from ${items.length} updates${checks}</div>${jsonView}`;
    $('sum-out').hidden = false;
    $('sum-feedback').hidden = false;
    $('sum-status').textContent = '';
  } catch (e) {
    // Graceful degradation: no AI engine (or it failed) → still give the reader a useful brief.
    if (!current()) return;
    $('sum-out').removeAttribute('aria-busy');
    lastSummary = quickSummary(items);
    $('sum-out').innerHTML = md(lastSummary) + `<div class="engine small muted">Quick summary built from ${items.length} updates, ranked by importance. ${
      e.code === 'OFF' ? 'AI writing is switched off in <a href="../options/options.html#ai">Settings</a>.'
        : e.code === 'NO_ENGINE'
        ? `For an AI-written brief, use Chrome's on-device AI (not available on this computer) or <a href="../options/options.html#ai">add a Claude API key</a>.`
        : `The AI engine failed: ${esc(e.message)}`}</div>`;
    $('sum-out').hidden = false;
    $('sum-feedback').hidden = false;
    $('sum-status').textContent = '';
  } finally {
    if (current()) { busy = false; $('summarize').disabled = !dayItems.length; }
  }
});

document.querySelectorAll('[data-vote]').forEach((b) => b.addEventListener('click', async () => {
  document.querySelectorAll('[data-vote]').forEach((x) => x.classList.toggle('voted', x === b));
  const { 'feedback.summaryVotes': votes = [] } = await chrome.storage.local.get('feedback.summaryVotes');
  votes.push({ at: Date.now(), vote: b.dataset.vote, items: dayItems.length });
  await chrome.storage.local.set({ 'feedback.summaryVotes': votes.slice(-200) });
}));

$('copy').addEventListener('click', async () => {
  const text = `AI Boop · ${$('date').textContent}\n\n${lastSummary || ''}\n\n---\n${digestText(dayItems, 80)}`;
  $('copy').textContent = await navigator.clipboard.writeText(text).then(() => 'Copied ✓', () => 'Couldn\'t copy');
  setTimeout(() => { $('copy').textContent = 'Copy brief'; }, 1500);
});

document.querySelectorAll('[data-day]').forEach((b) => b.addEventListener('click', () => {
  dayOffset = b.dataset.day === '24h' ? '24h' : Number(b.dataset.day);
  document.querySelectorAll('[data-day]').forEach((x) => x.setAttribute('aria-selected', String(x === b)));
  run++; busy = false;                     // a summary still being written belongs to the previous day
  $('sum-out').hidden = true; $('sum-feedback').hidden = true;
  $('sum-status').textContent = 'One click turns all of these updates into a short brief.';
  load();
}));

chrome.storage.onChanged.addListener((c, area) => { if (area === 'local' && c.items) load(); });
load();
paintLogos('curious');
