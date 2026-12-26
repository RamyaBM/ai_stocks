// End-to-end UI check in real Chrome (headless), with fixed data and no outside network.
// Run: npm run e2e     (macOS Chrome path by default; override with CHROME=/path/to/chrome)
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const EXT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PORT = 9400 + Math.floor(Math.random() * 300);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0, passed = 0;
const check = (name, ok, info = '') => { ok ? passed++ : failed++; console.log(`${ok ? '✔' : '✖'} ${name}${ok || info === '' ? '' : `  → ${JSON.stringify(info)}`}`); };

// ---------- local pages ----------
const server = createServer((req, res) => {
  if (req.url === '/feed.xml') return res.writeHead(200, { 'content-type': 'text/xml' }).end('<?xml version="1.0"?><note><a>1</a></note>');
  const strict = req.url === '/strict';
  res.writeHead(200, { 'content-type': 'text/html', ...(strict ? { 'content-security-policy': "default-src 'none'; require-trusted-types-for 'script'; trusted-types 'none'" } : {}) });
  res.end('<!doctype html><title>t</title><body style="height:3000px"><p>hello</p></body>');
}).listen(0);
const SITE = `http://localhost:${server.address().port}`;

// ---------- Chrome over CDP ----------
const profile = mkdtempSync(join(tmpdir(), 'boop-e2e-'));
const chromeProc = spawn(CHROME, ['--headless=new', `--user-data-dir=${profile}`, `--remote-debugging-port=${PORT}`, '--no-first-run', '--enable-unsafe-extension-debugging',
  '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE localhost , EXCLUDE 127.0.0.1', '--window-size=1280,860', 'about:blank'], { stdio: 'ignore' });
const BASE = `http://127.0.0.1:${PORT}`;
const list = async () => (await fetch(BASE + '/json/list')).json();
function connect(url) {
  const ws = new WebSocket(url); let id = 0; const pending = new Map(), contexts = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.method === 'Runtime.executionContextCreated') contexts.push(m.params.context);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  };
  const call = (method, params = {}) => new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
  return new Promise((r) => (ws.onopen = () => r({ call, contexts })));
}
const ev = async (c, expression, contextId) => {
  const r = await c.call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, ...(contextId ? { contextId } : {}) });
  if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description || 'eval failed');
  return r.result?.result?.value;
};
for (let i = 0; i < 40; i++) { try { await fetch(BASE + '/json/version'); break; } catch { await sleep(250); } }
const browser = await connect((await (await fetch(BASE + '/json/version')).json()).webSocketDebuggerUrl);

async function open(url, { init, focus = true, wait = 900 } = {}) {
  const { result: { targetId } } = await browser.call('Target.createTarget', { url: 'about:blank' });
  await sleep(150);
  const c = await connect((await list()).find((x) => x.id === targetId).webSocketDebuggerUrl);
  await c.call('Page.enable'); await c.call('Runtime.enable'); await c.call('DOM.enable');
  if (focus) await c.call('Emulation.setFocusEmulationEnabled', { enabled: true });
  if (init) await c.call('Page.addScriptToEvaluateOnNewDocument', { source: init });
  await c.call('Page.navigate', { url });
  await sleep(wait);
  /** Run fn(shadowRoot, arg) inside the card's closed shadow root. */
  const inCard = async (fn, arg) => {
    const { result } = await c.call('DOM.getDocument', { depth: -1, pierce: true });
    let root = null;
    (function walk(node) { if (node.nodeName?.toLowerCase() === 'ai-boop-widget') root = node.shadowRoots?.[0]; for (const k of node.children || []) walk(k); })(result.root);
    if (!root) return undefined;
    const { result: { object } } = await c.call('DOM.resolveNode', { backendNodeId: root.backendNodeId });
    const r = await c.call('Runtime.callFunctionOn', { objectId: object.objectId, functionDeclaration: `function (arg) { return (${fn})(this, arg); }`, arguments: [{ value: arg ?? null }], returnByValue: true, awaitPromise: true });
    if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description);
    return r.result.result.value;
  };
  return { c, inCard, eval: (e) => ev(c, e), close: () => browser.call('Target.closeTarget', { targetId }), isolated: () => c.contexts.filter((x) => x.auxData?.type === 'isolated' && /boop/i.test(x.name)).at(-1)?.id };
}
const click = (sel) => [`(r, s) => { const el = r.querySelector(s); if (!el) return 'missing'; el.click(); return 'ok'; }`, sel];

try {
  const ext = await open('chrome://extensions');
  await ext.eval(`new Promise(r => chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true }, () => r(1)))`);
  const { result: { id: EXT } } = await browser.call('Extensions.loadUnpacked', { path: EXT_DIR });
  await sleep(2500);
  const page = (p) => `chrome-extension://${EXT}/src/${p}`;
  // An extension page is our stable handle on chrome.storage (the worker may go to sleep).
  const ctl = await open(page('options/options.html'));
  const set = (o) => ctl.eval(`chrome.storage.local.set(${JSON.stringify(o)})`);
  const get = async (k) => ctl.eval(`chrome.storage.local.get(${JSON.stringify(k)}).then(d => d[${JSON.stringify(k)}])`);
  const setting = async (o) => set({ settings: { ...(await get('settings')), ...o } });
  const CATS = ['launch', 'breaking', 'tools', 'research', 'trending', 'opensource', 'curators'];
  const fixtures = () => {
    const now = Date.now();
    return Array.from({ length: 35 }, (_, i) => ({ id: `t:${i}`, sourceId: 'openai', source: 'OpenAI', trust: 'official', category: CATS[i % 7], title: `Story ${i}`, url: `https://example.com/${i}`, ts: now - i * 60e3, firstSeen: now - 60e3 }));
  };
  const reset = async (extra = {}) => { await set({ items: fixtures(), lastPoll: Date.now(), 'ui.lastSeenAt': 1, 'ui.minimized': false, 'feedback.hidden': [], 'feedback.dislikes': {}, 'ui.saved': [], 'ui.caughtUp': null, 'ui.pos': { right: 20, bottom: 20 }, ...extra }); await setting({ enabled: true, onboarded: true, follows: { companies: [], topics: [] }, hiddenSites: [], sound: false, disabledSources: [] }); };

  // ---------- floating card ----------
  await reset();
  let p = await open(SITE + '/');
  check('card renders', (await p.inCard(`r => r.querySelectorAll('.item').length`)) > 0);
  const foot = await p.inCard(`r => { const f = r.querySelector('.foot'); const fr = f.getBoundingClientRect(); return { inside: [...f.children].every((c) => { const b = c.getBoundingClientRect(); return b.left >= fr.left - 0.5 && b.right <= fr.right + 0.5; }), stocks: !!r.querySelector('[data-act=stocks]'), ctaFits: (() => { const c = r.querySelector('.cta.wide'); return c.scrollWidth <= c.clientWidth + 1; })() }; }`);
  check('card: the 📈 Stocks button sits in the bottom bar without pushing anything out', foot.stocks && foot.inside && foot.ctaFits, foot);
  if (process.env.SHOT_CARD) {
    const { result: { data } } = await p.c.call('Page.captureScreenshot', { format: 'png' });
    (await import('node:fs')).writeFileSync(process.env.SHOT_CARD, Buffer.from(data, 'base64'));
  }
  await p.inCard(...click('[data-key="all"]'));
  const chip = await p.inCard(`async r => { const row = r.querySelector('.chips'); row.scrollLeft = 9999; await new Promise(q => setTimeout(q, 80)); const list = r.querySelector('.list'); list.scrollTop = 400;
    [...r.querySelectorAll('.chip')].find(c => c.dataset.cat === 'curators').click(); const n = r.querySelector('.chips'), on = r.querySelector('.chip.on').getBoundingClientRect(), box = n.getBoundingClientRect();
    return { visible: on.left >= box.left - 1 && on.right <= box.right + 1, end: n.classList.contains('end') }; }`);
  check('filter row keeps its position when you pick a filter at the end', chip.visible && chip.end, chip);
  const top = await p.inCard(`async r => { r.querySelector('[data-cat="all"]').click(); r.querySelector('.list').scrollTop = 500; r.querySelector('[data-cat="launch"]').click(); r.querySelector('[data-cat="all"]').click(); r.querySelector('.list').scrollTop = 500; r.querySelector('[data-cat="all"]').click(); return r.querySelector('.list').scrollTop; }`);
  check('picking a filter starts at the top of the list', top === 0, top);
  await p.inCard(...click('[data-act="menu"]'));
  await p.c.call('Input.dispatchMouseEvent', { type: 'mousePressed', x: 60, y: 60, button: 'left', clickCount: 1 });
  await p.c.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 60, y: 60, button: 'left', clickCount: 1 });
  check('⋯ menu closes when you click the page', await p.inCard(`r => !r.querySelector('.menu')`));
  await p.inCard(`r => { const b = r.querySelector('[data-act="minimize"]'); b.focus(); b.click(); }`);
  check('keyboard focus follows minimize → bubble', (await p.inCard(`r => r.activeElement?.dataset.act`)) === 'expand');
  await p.inCard(...click('[data-act="expand"]'));
  // Drag, then lose the mouse-up (released over an iframe or outside the window).
  const box = await p.inCard(`r => { const b = r.querySelector('.brand').getBoundingClientRect(); return { x: b.x + 20, y: b.y + 10 }; }`);
  const mouse = (type, x, y, buttons) => p.c.call('Input.dispatchMouseEvent', { type, x, y, button: buttons || type === 'mousePressed' ? 'left' : 'none', buttons, clickCount: 1 });
  await mouse('mousePressed', box.x, box.y, 1); await mouse('mouseMoved', box.x - 80, box.y - 20, 1);
  const x1 = await p.inCard(`r => r.host.getBoundingClientRect().x`);
  await mouse('mouseMoved', box.x - 300, box.y - 60, 0);
  const x2 = await p.inCard(`r => r.host.getBoundingClientRect().x`);
  check('dragging works', x1 < box.x - 80, x1);
  check('card does not stick to the cursor after a lost mouse-up', Math.abs(x1 - x2) < 2, { x1, x2 });
  await mouse('mouseReleased', box.x - 300, box.y - 60, 0);
  await p.inCard(`async r => { for (let i = 0; i < 2; i++) { r.querySelector('.item [data-act="dislike"]').click(); r.querySelector('[data-act="undo-hide"]')?.click(); await new Promise(q => setTimeout(q, 60)); } }`);
  await sleep(200);
  check('Undo also takes back the "not interested" vote', !((await get('feedback.dislikes'))?.openai), await get('feedback.dislikes'));
  await p.c.call('Emulation.setEmulatedMedia', { media: 'print' });
  check('card is left out of printed pages', (await p.eval(`getComputedStyle(document.querySelector('ai-boop-widget')).display`)) === 'none');
  await p.close();

  await reset();
  p = await open(SITE + '/', { wait: 600 });
  await ev(p.c, `document.hasFocus = () => false`, p.isolated()); await sleep(3200);      // as if another window were in front
  const away = await get('ui.lastSeenAt');
  await ev(p.c, `delete document.hasFocus`, p.isolated());
  await p.eval(`window.dispatchEvent(new Event('focus'))`); await sleep(3200);
  check('coming back to a tab with the card open marks updates as seen', away === 1 && (await get('ui.lastSeenAt')) > 1, { away, now: await get('ui.lastSeenAt') });
  await p.close();

  for (const [label, s] of [['card switched off', { enabled: false }], ['card hidden on this site', { hiddenSites: ['localhost'] }]]) {
    await reset(); await setting(s);
    p = await open(SITE + '/', { wait: 3600 });
    check(`${label}: browsing does not clear the toolbar badge`, (await get('ui.lastSeenAt')) === 1);
    if (s.hiddenSites) {
      await setting({ sound: true });
      const iso = p.isolated();
      await ev(p.c, `globalThis.__beeps = 0; globalThis.AudioContext = class { constructor() { globalThis.__beeps++; throw 0; } }; 1`, iso);
      await set({ items: [{ ...fixtures()[0], id: 'fresh:1', firstSeen: Date.now() + 1000 }, ...fixtures()] }); await sleep(400);
      const beeps = await ev(p.c, `globalThis.__beeps`, iso);
      check('no sound on a site where the card is hidden', beeps === 0, beeps);
      await ctl.eval(`chrome.tabs.query({}).then(ts => Promise.all(ts.map(t => chrome.tabs.sendMessage(t.id, { type: 'toggleCard' }).catch(() => {}))))`); await sleep(300);
      check('keyboard shortcut on a hidden site does not minimize the card everywhere', (await get('ui.minimized')) === false);
    }
    await p.close();
  }

  // ---------- v2: interests, For you, Catch me up, Saved, moods ----------
  await reset({ lastPoll: 0 }); await setting({ onboarded: false });
  const named = (extra = []) => [...extra, { ...fixtures()[0], id: 'c1', title: 'Claude learns to paint', source: 'Reuters', trust: 'press', category: 'breaking' }, ...fixtures().map((i) => ({ ...i, source: 'Blog', trust: 'press' }))];
  await set({ items: named() }); await sleep(300);
  p = await open(SITE + '/');
  check('first visit asks what you care about, even before the first news is in', await p.inCard(`r => !!r.querySelector('.picker')`));
  await p.inCard(`r => { for (const k of ['anthropic', 'nvidia', 'research']) r.querySelector('[data-key="' + k + '"]').click(); }`); await sleep(500);
  const fl = (await get('settings')).follows;
  check('three quick taps are all saved', JSON.stringify(fl) === '{"companies":["anthropic","nvidia"],"topics":["research"]}', fl);
  await p.inCard(...click('[data-act="picked"]')); await sleep(400);
  const first = await p.inCard(`r => r.querySelector('.item')?.innerText`);
  check('"For you" says why a story is there', /Claude learns to paint[^]*Because you follow Anthropic/.test(first), first);
  check('"For you" leaves out what you do not follow', !(await p.inCard(`r => [...r.querySelectorAll('.item')].some(i => /Story 0\b/.test(i.innerText))`)));
  await p.close(); p = await open(SITE + '/');
  check('interests are asked only once', await p.inCard(`r => !r.querySelector('.picker') && !!r.querySelector('.hello')`));

  const height = `r => r.querySelector('.card').getBoundingClientRect().height`;
  const h1 = await p.inCard(height);
  await p.inCard(...click('[data-act="catchup"]'));
  const tale = (f) => p.inCard(`r => { const t = r.querySelector('.tale'); return t && { of: t.querySelector('.of')?.textContent, h: t.querySelector('h2').textContent, full: t.querySelectorAll('.bars i.full').length }; }`);
  const t1 = await tale();
  check('Catch me up starts at story 1 of 5', t1?.of === '1 of 5', t1);
  check('the card keeps its size', Math.abs(h1 - await p.inCard(height)) < 1);
  await p.c.call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowRight', code: 'ArrowRight' }); await sleep(80);
  const t2 = await tale();
  check('→ key goes to the next story', t2?.of === '2 of 5' && t2.h !== t1.h, t2);
  await set({ items: named([{ ...fixtures()[0], id: 'late', title: 'Nvidia news just in', firstSeen: Date.now(), ts: Date.now() }]) }); await sleep(400);
  check('news arriving meanwhile does not move you', (await tale())?.h === t2.h, await tale());
  await p.c.call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowLeft', code: 'ArrowLeft' }); await sleep(80);
  check('← key goes back', (await tale())?.h === t1.h);
  // Listen, with a fake voice: it reads, moves on by itself, and stops when told to.
  await ev(p.c, `globalThis.__said = []; globalThis.__cancels = 0; Object.defineProperty(globalThis, 'speechSynthesis', { configurable: true, value: { getVoices: () => [], cancel() { __cancels++; }, speak(u) { __said.push(u.text); if (__said.length < 3) setTimeout(() => u.onend?.(), 60); } } }); 1`, p.isolated());
  await p.inCard(...click('[data-act="tale-listen"]')); await sleep(1500);
  const said = await ev(p.c, `__said`, p.isolated());
  check('Listen reads a story, then moves to the next by itself', said.length === 3 && said[0].startsWith(t1.h) && (await tale())?.of === '3 of 5', { said, t: await tale() });
  await p.inCard(...click('[data-act="tale-next"]')); await sleep(100);
  check('Next while listening reads the new story', (await ev(p.c, `__said.length`, p.isolated())) === 4);
  await p.inCard(...click('[data-act="tale-listen"]')); await sleep(100);
  check('Stop stops the voice', (await ev(p.c, `__cancels`, p.isolated())) >= 2 && await p.inCard(`r => r.querySelector('[data-act="tale-listen"]').getAttribute('aria-pressed') === 'false'`));
  const keep = (await tale()).h;
  await p.inCard(...click('.tale [data-act="save"]')); await sleep(200);
  await p.inCard(...click('[data-act="tale-next"]')); await p.inCard(...click('[data-act="tale-next"]')); await sleep(100);
  check('the last story ends on "all caught up"', /all caught up/i.test((await tale())?.h), await tale());
  await p.inCard(...click('.cta[data-act="tale-close"]')); await sleep(100);
  const cta = () => p.inCard(`r => r.querySelector('[data-act="catchup"]').textContent`);
  check('afterwards the button says you are caught up', /all caught up/i.test(await cta()), await cta());
  await set({ items: [{ ...fixtures()[0], id: 'brandnew', title: 'Nvidia again', firstSeen: Date.now(), ts: Date.now() }, ...named()] }); await sleep(400);
  check('only the story that arrived since is offered next', /Catch me up 1 story/.test(await cta()), await cta());
  await set({ items: [fixtures()[20]] }); await sleep(300);          // the saved story itself is cleaned up
  await p.inCard(...click('[data-key="saved"]'));
  check('a saved story outlives the news clean-up', (await p.inCard(`r => r.querySelector('.item .title')?.textContent`)) === keep);
  await p.inCard(...click('.item [data-act="save"]')); await sleep(200); await p.inCard(...click('[data-act="undo-save"]')); await sleep(200);
  check('removing a saved story can be undone', (await get('ui.saved')).length === 1, await get('ui.saved'));

  const faceNow = () => p.inCard(`r => r.querySelector('.bubble')?.className.replace('bubble ', '').split(' ')[0]`);
  const one = (o) => ({ ...fixtures()[0], source: 'Blog', trust: 'press', firstSeen: Date.now(), ...o });
  await reset({ 'ui.minimized': true, 'ui.lastSeenAt': Date.now() - 5000 });
  const moods = [];
  for (const items of [[one({ seed: true })], [one({ category: 'research' })], [one({ category: 'launch' })], [one({ category: 'launch' }), one({ id: 'o', category: 'outage', status: 'active' })]]) { await set({ items }); await sleep(250); moods.push(await faceNow()); }
  check('Boop: sleepy, curious, excited, worried', moods.join() === 'sleepy,curious,excited,worried', moods);
  await set({ items: fixtures() }); await sleep(300);
  const tell = () => ctl.eval(`chrome.tabs.query({}).then(async ts => { for (const t of ts) { const r = await chrome.tabs.sendMessage(t.id, { type: 'catchUp' }).catch(() => null); if (r) return r; } return null; })`);
  check('popup\'s "Catch me up" opens the stories on the page', (await tell())?.ok === true && !!(await tale()));
  await p.inCard(...click('[data-act="tale-close"]')); await setting({ hiddenSites: ['localhost'] }); await sleep(200);
  check('...and reports back when the card is hidden there', (await tell())?.ok === false);
  await p.close();

  await reset();
  p = await open(SITE + '/strict');
  check('card works and is styled on a site with the strictest security policy', (await p.inCard(`r => getComputedStyle(r.querySelector('.card')).borderRadius`)) === '18px');
  await p.close();
  p = await open(SITE + '/feed.xml'); await p.close();

  // ---------- popup ----------
  const stubTab = (url) => `chrome.tabs.query = async () => [{ id: 1, url: ${JSON.stringify(url)} }];`;
  await reset(); await setting({ hiddenSites: ['google.com'] });
  p = await open(page('popup/popup.html'), { init: stubTab('https://mail.google.com/x'), wait: 2600 });
  check('popup: "new for you" stays readable after the badge clears', (await p.eval(`document.getElementById('t-new').textContent`)) === '35', await p.eval(`document.getElementById('t-new').textContent`));
  check('popup: site switch agrees with the card on sub-domains of a hidden site', (await p.eval(`document.getElementById('siteOn').checked`)) === false);
  await p.eval(`document.getElementById('siteOn').click()`); await sleep(300);
  check('popup: switching the site back on really shows the card there', !(await get('settings')).hiddenSites.includes('google.com'));
  check('popup: "Show on <site>" is one line', await p.eval(`(() => { const b = document.getElementById('host'), t = document.createRange(); t.selectNodeContents(b.previousSibling); return Math.abs(t.getBoundingClientRect().bottom - b.getBoundingClientRect().bottom) < 4; })()`));
  await set({ syncStatus: { state: 'offline' } }); await sleep(200);
  check('popup: fits Chrome\'s 600 px limit without scrolling', (await p.eval(`document.querySelector('.pop').getBoundingClientRect().height`)) < 600, await p.eval(`document.querySelector('.pop').getBoundingClientRect().height`));
  check('popup: says so when offline', /offline/i.test(await p.eval(`document.getElementById('status').textContent`)), await p.eval(`document.getElementById('status').textContent`));
  await p.close();

  // ---------- daily brief ----------
  const now = Date.now();
  await reset({ items: [...fixtures(), { id: 'old', sourceId: 'status-claude', source: 'Claude', trust: 'official', category: 'outage', status: 'active', title: 'Claude: long outage', url: 'https://status.claude.com', ts: now - 3 * 86400e3, firstSeen: 5 }] });
  p = await open(page('brief/brief.html'), { init: `self.Summarizer = { availability: async () => 'available', create: async () => ({ summarize: () => new Promise(r => setTimeout(() => r('- SUMMARY-OF-24H'), 900)) }) };` });
  check('brief: an outage that is still going on is listed, even if it began days ago', /long outage/.test(await p.eval(`document.getElementById('sections').innerText`)));
  await p.eval(`document.getElementById('summarize').click()`); await sleep(150);
  await set({ items: fixtures() }); await sleep(250);
  check('brief: Summarize cannot be started twice when news arrives meanwhile', await p.eval(`document.getElementById('summarize').disabled`));
  await p.eval(`document.querySelector('[data-day="1"]').click()`); await sleep(1300);
  check('brief: a summary never appears under a different day', await p.eval(`document.getElementById('sum-out').hidden`));
  await setting({ aiProvider: 'off' }); await p.eval(`document.querySelector('[data-day="24h"]').click()`); await sleep(200);
  await p.eval(`document.getElementById('summarize').click()`); await sleep(300);
  check('brief: "AI off" is not reported as "not available on this computer"', !/not available on this computer/.test(await p.eval(`document.getElementById('sum-out').innerText`)));
  await p.close(); await setting({ aiProvider: 'auto' });

  // Claude path: streamed JSON, validated, retried once. api.anthropic.com is faked inside the page.
  await setting({ aiProvider: 'claude' }); await set({ 'secret.claudeApiKey': 'sk-ant-test' });
  p = await open(page('brief/brief.html'), { init: `(() => {
    const good = { lead: 'STREAMED-LEAD about OpenAI.', top_stories: [{ name: 'OpenAI', text: 'GPT-Live launched.' }], outages: [], for_builders: [{ name: 'vLLM', text: 'A release.' }], worth_a_look: [] };
    const bad = { ...good, outages: [{ service: 'Claude', status: 'down', text: 'x' }] };
    const enc = new TextEncoder(), ev = (o) => enc.encode('event: ' + o.type + '\\ndata: ' + JSON.stringify(o) + '\\n\\n');
    self.__claudeCalls = [];
    const real = self.fetch;
    self.fetch = async (url, init) => {
      if (!String(url).startsWith('https://api.anthropic.com/')) return real(url, init);
      const body = JSON.parse(init.body); self.__claudeCalls.push(body);
      const text = JSON.stringify(self.__claudeCalls.length === 1 ? bad : good);
      const parts = text.match(/[\\s\\S]{1,6}/g);
      return new Response(new ReadableStream({ async start(c) {
        c.enqueue(ev({ type: 'message_start', message: { model: 'claude-haiku-5-5', usage: { input_tokens: 900, output_tokens: 1 } } }));
        for (const t of parts) { await new Promise((r) => setTimeout(r, 25)); c.enqueue(ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: t } })); }
        c.enqueue(ev({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 120 } }));
        c.close();
      } }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };
  })();` });
  await p.eval(`document.getElementById('summarize').click()`); await sleep(700);
  const mid = await p.eval(`({ shown: !document.getElementById('sum-out').hidden, text: document.getElementById('sum-out').innerText, caret: !!document.querySelector('#sum-out .cursor') })`);
  check('brief: Claude\'s reply appears while it is still arriving', mid.shown && mid.caret && /STREAMED-LEAD/.test(mid.text), mid);
  await sleep(3500);
  const done = await p.eval(`({ text: document.getElementById('sum-out').innerText, caret: !!document.querySelector('#sum-out .cursor'), json: !!document.querySelector('#sum-out details.json pre'), calls: self.__claudeCalls.map((c) => ({ stream: c.stream, model: c.model, n: c.messages.length, last: c.messages.at(-1).content.slice(0, 200) })) })`);
  check('brief: Claude is called with streaming on, using Haiku', done.calls[0]?.stream === true && /haiku/.test(done.calls[0]?.model), done.calls[0]);
  check('brief: an invalid reply is retried once, with the validation error', done.calls.length === 2 && done.calls[1].n === 3 && /status must be "ongoing" or "resolved"/.test(done.calls[1].last), done.calls);
  check('brief: the finished brief says it is valid JSON after the retry', /valid JSON after 1 retry/.test(done.text) && !done.caret && /Claude Haiku/.test(done.text), done.text);
  check('brief: the validated JSON can be viewed', done.json);
  await p.close(); await setting({ aiProvider: 'auto' }); await set({ 'secret.claudeApiKey': '' });

  // ---------- stock tracker ----------
  await set({ 'stocks.watchlist': null });
  const fakeYahoo = `(() => {
    // A made-up year of prices with a clear rise, fall and recovery.
    const days = []; const start = Date.UTC(2025, 11, 22);
    for (let d = 0, n = 0; n < 252; d++) { const t = start + d * 864e5; const wd = new Date(t).getUTCDay(); if (wd && wd < 6) { days.push(t / 1000 + 14.5 * 3600); n++; } }
    const curve = (i) => 100 + (i < 90 ? i * 0.6 : i < 150 ? 154 - (i - 90) * 0.9 - 0 : 100 + (i - 150) * 0.5) + Math.sin(i / 3) * 2;
    self.__yahoo = (sym) => ({ chart: { result: [{ meta: { symbol: sym, currency: 'USD', longName: sym + ' Corp', exchangeName: 'NMS', gmtoffset: -18000, regularMarketPrice: +curve(251).toFixed(2), regularMarketTime: days[251] + 6 * 3600 },
      timestamp: days, indicators: { quote: [{ close: days.map((_, i) => +curve(i).toFixed(2)) }] } }], error: null } });
    const real = self.fetch;
    self.fetch = async (url, init) => {
      const u = String(url);
      if (u.includes('/v8/finance/chart/')) return Response.json(self.__yahoo(decodeURIComponent(u.split('/chart/')[1].split('?')[0])));
      if (u.includes('/v1/finance/search')) return Response.json({ quotes: [{ symbol: 'TSM', longname: 'Taiwan Semiconductor Manufacturing', exchDisp: 'NYSE', quoteType: 'EQUITY' }] });
      return real(url, init);
    };
  })();`;
  p = await open(page('agent/agent.html'), { init: fakeYahoo, wait: 1500 });
  const tr = await p.eval(`({ tab: !document.getElementById('tab-tracker').hidden, items: document.querySelectorAll('#watchlist .wlitem').length, sel: document.querySelector('.wlitem[aria-selected=true] .sym')?.textContent,
    price: document.getElementById('d-price').textContent, svg: !!document.querySelector('#chart svg .line'), pivots: document.querySelectorAll('#chart .pivot').length, peaks: document.querySelectorAll('#chart .pivot.peak').length,
    tags: [...document.querySelectorAll('#chart .tag text')].map((t) => t.textContent), stats: [...document.querySelectorAll('#stats .k')].map((k) => k.textContent), journey: [...document.querySelectorAll('#journey li')].map((l) => l.innerText) })`);
  check('tracker: opens first, with 8 default companies and the first selected', tr.tab && tr.items === 8 && tr.sel === 'NVDA', tr);
  check('tracker: shows the live price and a chart', /^\$\d/.test(tr.price) && tr.svg, tr.price);
  check('tracker: marks the high, the low and the turning points', tr.tags.some((t) => /High \$/.test(t)) && tr.tags.some((t) => /Low \$/.test(t)) && tr.pivots >= 2 && tr.peaks >= 1, tr);
  check('tracker: stats tiles for change, highest, lowest and distance from both', JSON.stringify(tr.stats) === JSON.stringify(['Change, 1 year', 'Highest close', 'Lowest close', 'Now vs. high', 'Now vs. low']), tr.stats);
  check('tracker: the journey lists the rises and falls in plain words', tr.journey.length >= 3 && /^▲\s*Rose/.test(tr.journey[0]) && tr.journey.some((j) => /Fell .* to a low of/.test(j)), tr.journey);
  const sm = await p.eval(`({ shown: !document.getElementById('smart').hidden, keys: [...document.querySelectorAll('#smart .k')].map((k) => k.textContent), meter: !!document.querySelector('#smart .meter .dot'), sigs: document.querySelector('#smart .sigs').innerText, lines: document.querySelectorAll('#chart .lvl').length })`);
  check('tracker: smart levels learned from the stock\'s own history are shown', sm.shown && JSON.stringify(sm.keys) === JSON.stringify(['Usual pullback', 'Usual rally', 'Low alert level', 'High alert level', 'Usual daily move']) && sm.meter && sm.sigs.length > 5, sm);
  await p.eval(`document.querySelector('[data-range="6mo"]').click()`); await sleep(400);
  check('tracker: 6-month view relabels the stats', await p.eval(`document.querySelector('#stats .k').textContent`) === 'Change, 6 months');
  await p.eval(`(() => { const b = document.querySelector('#chart svg'); const r = b.getBoundingClientRect(); b.dispatchEvent(new PointerEvent('pointermove', { clientX: r.left + r.width / 2, clientY: r.top + 50, bubbles: true })); })()`); await sleep(100);
  check('tracker: hovering the chart shows the date and close', /Close \$/.test(await p.eval(`document.querySelector('#chart .tip').innerText`)));
  await p.eval(`document.getElementById('add-q').value = 'taiwan semi'; document.getElementById('add-form').requestSubmit()`); await sleep(400);
  await p.eval(`document.querySelector('[data-add="TSM"]').click()`); await sleep(600);
  const added = await p.eval(`({ n: document.querySelectorAll('#watchlist .wlitem').length, sel: document.querySelector('.wlitem[aria-selected=true] .sym')?.textContent })`);
  check('tracker: search adds a company and selects it', added.n === 9 && added.sel === 'TSM' && (await get('stocks.watchlist')).some((s) => s.symbol === 'TSM'), added);
  if (process.env.SHOT_TRACKER) {
    await p.eval(`document.querySelector('[data-range="1y"]').click()`); await sleep(400);
    await p.c.call('Emulation.setDeviceMetricsOverride', { width: 1100, height: 1500, deviceScaleFactor: 1, mobile: false }); await sleep(300);
    await p.eval(`scrollTo(0, 0)`);
    const { result: { data } } = await p.c.call('Page.captureScreenshot', { format: 'png' });
    (await import('node:fs')).writeFileSync(process.env.SHOT_TRACKER, Buffer.from(data, 'base64'));
  }
  await p.eval(`document.querySelector('[data-remove="TSM"]').click()`); await sleep(300);
  check('tracker: a company can be removed', !(await get('stocks.watchlist')).some((s) => s.symbol === 'TSM'));
  await p.eval(`document.getElementById('tab-btn-agent').click()`);
  check('tracker: the agent tab is one click away', await p.eval(`!document.getElementById('tab-agent').hidden && document.getElementById('tab-tracker').hidden`));
  await p.eval(`document.getElementById('tab-btn-tracker').click()`);
  await p.close(); await set({ 'stocks.watchlist': null });

  // ---------- stock agent ----------
  await set({ 'secret.claudeApiKey': 'sk-ant-test', 'agent.watches': [], 'agent.logs': [] });
  p = await open(page('agent/agent.html'), { init: `(() => {
    const NOW = Math.floor(Date.now() / 1000);
    const chart = { chart: { result: [{ meta: { symbol: 'AAPL', currency: 'USD', longName: 'Apple Inc.', gmtoffset: -18000, regularMarketPrice: 200, regularMarketTime: NOW },
      timestamp: [NOW - 86400, NOW], indicators: { quote: [{ close: [190, 200] }] } }], error: null } };
    let n = 0; self.__sent = [];
    const steps = [
      { stop_reason: 'tool_use', usage: { input_tokens: 10, output_tokens: 5 }, content: [{ type: 'text', text: 'I will get the current price first.' }, { type: 'tool_use', id: 'a', name: 'get_stock_price', input: { symbol: 'AAPL' } }] },
      { stop_reason: 'tool_use', usage: { input_tokens: 10, output_tokens: 5 }, content: [{ type: 'text', text: 'Now 2% above it.' }, { type: 'tool_use', id: 'b', name: 'calculate', input: { expression: '200 * 1.02' } }] },
      { stop_reason: 'tool_use', usage: { input_tokens: 10, output_tokens: 5 }, content: [{ type: 'tool_use', id: 'c', name: 'watch_price', input: { symbol: 'AAPL', condition: 'above', price: 204 } }] },
      { stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 5 }, content: [{ type: 'text', text: 'Done: I will **notify you** when AAPL goes above 204.' }] },
    ];
    const real = self.fetch;
    self.fetch = async (url, init) => {
      const u = String(url);
      if (u.startsWith('https://api.anthropic.com/')) { self.__sent.push(JSON.parse(init.body).messages.length); await new Promise((r) => setTimeout(r, 150)); return Response.json(steps[n++]); }
      if (u.startsWith('https://query1.finance.yahoo.com/v8/finance/chart/')) return Response.json(chart);
      return real(url, init);
    };
  })();` });
  await p.eval(`document.querySelector('[data-ex="5"]').click()`);
  check('agent: an example fills the question box', /Apple rises 2%/.test(await p.eval(`document.getElementById('q').value`)));
  await p.eval(`document.getElementById('go').click()`); await sleep(1800);
  const ag = await p.eval(`({ steps: [...document.querySelectorAll('#chain .step')].map((s) => s.className.replace('step ', '')), text: document.getElementById('chain').innerText, sent: self.__sent, watches: document.getElementById('watches').innerText, logs: document.getElementById('logs').innerText, copy: document.getElementById('copy').disabled })`);
  check('agent: every LLM call carries the whole history (1, 3, 5, 7 messages)', JSON.stringify(ag.sent) === '[1,3,5,7]', ag.sent);
  check('agent: the chain shows query, LLM steps, tool calls, results and the final answer', JSON.stringify(ag.steps) === JSON.stringify(['query', 'llm', 'tool', 'result', 'llm', 'tool', 'result', 'llm', 'tool', 'result', 'llm', 'final']), ag.steps);
  check('agent: tool calls and results are readable', /get_stock_price\(\{"symbol":"AAPL"\}\)/.test(ag.text) && /200 \* 1\.02 = 204/.test(ag.text) && /notify you/.test(ag.text), ag.text);
  check('agent: watch_price really creates a watch, listed on the page', /AAPL · notify when above 204/.test(ag.watches) && (await get('agent.watches')).length === 1, ag.watches);
  check('agent: the run is saved as a downloadable log', /Apple rises 2%/.test(ag.logs) && !ag.copy && /## LLM call 3/.test((await get('agent.logs'))[0].md), ag.logs);
  if (process.env.SHOT) {   // optional: SHOT=/path.png saves a picture of the agent page
    await p.c.call('Emulation.setDeviceMetricsOverride', { width: 1100, height: 1700, deviceScaleFactor: 1, mobile: false });
    await p.eval(`document.querySelectorAll('details').forEach((d) => d.open = false); scrollTo(0, 0)`); await sleep(300);
    const { result: { data } } = await p.c.call('Page.captureScreenshot', { format: 'png' });
    (await import('node:fs')).writeFileSync(process.env.SHOT, Buffer.from(data, 'base64'));
  }
  await p.eval(`document.querySelector('[data-simulate]').click()`); await sleep(800);
  const notes = await p.eval(`new Promise((r) => chrome.notifications.getAll((n) => r(Object.keys(n))))`);
  check('agent: 🧪 Test shows a real watch notification and keeps the watch', notes.some((id) => id.startsWith('watch-')) && (await get('agent.watches')).length === 1, notes);
  await p.eval(`chrome.notifications.getAll((n) => Object.keys(n).forEach((id) => chrome.notifications.clear(id)))`); await sleep(200);
  await p.eval(`(() => { const orig = chrome.runtime.sendMessage.bind(chrome.runtime); chrome.runtime.sendMessage = (m) => m.type === 'simulateWatch' ? Promise.resolve({ ok: false, error: 'unknown message' }) : orig(m); })()`);
  await sleep(2700); await p.eval(`document.querySelector('[data-simulate]').click()`); await sleep(800);
  const notes2 = await p.eval(`new Promise((r) => chrome.notifications.getAll((n) => r(Object.keys(n))))`);
  check('agent: 🧪 Test still works when the background script is an old copy', notes2.some((id) => id.startsWith('watch-')) && /Test notification sent/.test(await p.eval(`document.getElementById('watch-msg').textContent`)), notes2);
  await p.eval(`document.querySelector('[data-unwatch]').click()`); await sleep(300);
  check('agent: a watch can be removed', (await get('agent.watches')).length === 0);
  await p.close(); await set({ 'secret.claudeApiKey': '', 'agent.logs': [] });

  // ---------- settings ----------
  p = await open(page('options/options.html'));
  const kept = await p.eval(`(async () => { const el = document.querySelector('[data-cat="research"]'); el.focus(); el.click(); await new Promise(r => setTimeout(r, 400)); const ok = document.activeElement?.dataset.cat === 'research'; document.querySelector('[data-cat="research"]').click(); await new Promise(r => setTimeout(r, 300)); return ok; })()`);
  check('settings: keyboard focus stays on the switch you toggled', kept);
  await p.eval(`(async () => { document.querySelector('[data-src="hn"]').click(); document.querySelector('[data-src="verge"]').click(); await new Promise(r => setTimeout(r, 400)); })()`);
  check('settings: two quick toggles are both saved', JSON.stringify((await get('settings')).disabledSources.toSorted()) === '["hn","verge"]', (await get('settings')).disabledSources);
  await p.eval(`(async () => { document.querySelector('[data-follow="xai"]').click(); document.querySelector('[data-follow="meta"]').click(); await new Promise(r => setTimeout(r, 400)); })()`);
  check('settings: interests can be changed there too', (await get('settings')).follows.companies.join() === 'xai,meta', (await get('settings')).follows);
  await p.eval(`document.getElementById('siteInput').value = 'https://Meet.Google.com:443/abc'; document.getElementById('addSite').requestSubmit()`); await sleep(200);
  await p.eval(`document.getElementById('siteInput').value = 'zoom.us:8080'; document.getElementById('addSite').requestSubmit()`); await sleep(200);
  check('settings: hidden sites are cleaned up to a plain host name', JSON.stringify((await get('settings')).hiddenSites) === '["meet.google.com","zoom.us"]', (await get('settings')).hiddenSites);
  await p.close();

  // ---------- extension reload + Chrome's own error list ----------
  await reset();
  p = await open(SITE + '/');
  await ext.eval(`new Promise(r => chrome.developerPrivate.reload('${EXT}', { failQuietly: true }, () => r(1)))`); await sleep(4500);
  check('after an extension update, old tabs do not keep a dead card', await p.eval(`!document.querySelector('ai-boop-widget')`));
  const errs = await ext.eval(`new Promise(r => chrome.developerPrivate.getExtensionInfo('${EXT}', (i) => r([...(i.runtimeErrors || []), ...(i.manifestErrors || [])].map(e => e.message))))`);
  check('Chrome\'s extension error list is empty', errs.length === 0, errs);
} catch (e) { failed++; console.error('CRASH', e); } finally {
  chromeProc.kill(); server.close();
  await sleep(500); rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
