// Smart levels and the always-on stock monitor (with fake Yahoo, Telegram and Claude).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeLevels, evaluateSignals, positionBetween } from '../src/agent/signals.js';
import { runCheck, buildMessage, pretendPrice } from '../server/monitor.mjs';
import { simulateWatch } from '../src/agent/watch.js';
import { notify } from '../server/notify.mjs';

// Two years of weekday closes that swing up ~20% and down ~10% in turn, then a final leg we choose.
function history(finalLeg = [], start = Date.UTC(2025, 0, 6)) {
  const closes = [];
  let p = 100;
  for (let cycle = 0; cycle < 8; cycle++) {
    for (let i = 0; i < 30; i++) closes.push((p *= 1 + 0.2 / 30));      // ≈ +22% rally
    for (let i = 0; i < 25; i++) closes.push((p *= 1 - 0.1 / 25));      // ≈ −10% pullback
  }
  for (const f of finalLeg) closes.push((p *= 1 + f));
  const bars = [];
  for (let d = 0, n = 0; n < closes.length; d++) {
    const t = start + d * 864e5, wd = new Date(t).getUTCDay();
    if (wd === 0 || wd === 6) continue;
    bars.push({ t: t / 1000 + 14.5 * 3600, date: new Date(t).toISOString().slice(0, 10), close: Math.round(closes[n] * 100) / 100 });
    n++;
  }
  return bars;
}

test('computeLevels learns the usual pullback and rally from the history', () => {
  const L = computeLevels(history());
  assert.ok(L.usual_pullback_pct > 9 && L.usual_pullback_pct < 11, L.usual_pullback_pct);
  assert.ok(L.usual_rally_pct > 20 && L.usual_rally_pct < 24, L.usual_rally_pct);
  assert.ok(L.pullbacks_seen >= 6 && !L.estimated);
  assert.ok(L.low_threshold < L.recent_high.price && L.high_threshold > L.recent_low.price);
  assert.equal(computeLevels(history().slice(0, 30)), null, 'too little history');
});

test('evaluateSignals fires on a usual pullback, a 52-week high, and an unusual day', () => {
  const real = computeLevels(history());
  // The made-up history only ever trends up, so give it a wider 52-week range to test the other signals alone.
  const L = { ...real, high_52w: { date: 'x', price: real.high_threshold * 2 }, low_52w: { date: 'y', price: real.low_threshold / 2 } };
  assert.deepEqual(evaluateSignals(L, { price: (L.low_threshold + L.high_threshold) / 2, change_pct: 0.2 }).map((s) => s.id), []);
  const pull = evaluateSignals(L, { price: L.low_threshold - 0.5, change_pct: -0.4 });
  assert.ok(pull.some((s) => s.id === 'pullback' && s.direction === 'down' && /usual pullback is/.test(s.detail)));
  assert.ok(evaluateSignals(real, { price: real.high_52w.price * 1.01, change_pct: 0.3 }).some((s) => s.title === 'New 52-week high'));
  const big = evaluateSignals(L, { price: (L.low_threshold + L.high_threshold) / 2, change_pct: -6 });
  assert.deepEqual(big.map((s) => s.id), ['bigday']);
  assert.match(big[0].detail, /usually moves about/);
  assert.equal(positionBetween(L, L.low_threshold), 0);
  assert.equal(positionBetween(L, L.high_threshold), 100);
});

// ---------- the monitor ----------
function fakeYahoo(barsBySymbol) {
  return async (url) => {
    const u = new URL(url);
    if (u.hostname === 'api.telegram.org') return Response.json({ ok: true });
    const sym = decodeURIComponent(u.pathname.split('/').pop());
    const bars = barsBySymbol[sym];
    if (!bars) return Response.json({ chart: { result: null, error: { code: 'Not Found' } } }, { status: 404 });
    const last = bars.at(-1);
    return Response.json({ chart: { error: null, result: [{
      meta: { symbol: sym, currency: 'USD', longName: `${sym} Inc.`, gmtoffset: -18000, regularMarketPrice: last.close, regularMarketTime: last.t + 6 * 3600 },
      timestamp: bars.map((b) => b.t), indicators: { quote: [{ close: bars.map((b) => b.close) }] } }] } });
  };
}

test('the monitor alerts once on a new signal, stays quiet after, and re-arms when it clears', async () => {
  const quiet = history([0.004, 0.004]);                                       // mid-rally: nothing unusual
  const dropping = history(Array(20).fill(-0.007));                            // ≈ −13% from the high: past the usual 10%
  const sent = [];
  const send = async (m) => { sent.push(m); return ['telegram']; };
  const config = { stocks: ['AAPL', 'NOPE'], explain_with_ai: false };
  const now = () => Date.parse('2026-12-24T18:00:00Z');

  let r = await runCheck({ config, fetchImpl: fakeYahoo({ AAPL: quiet }), send, now, log: () => {} });
  assert.equal(r.alerts.length, 0);
  assert.deepEqual(r.errors.map((e) => e.symbol), ['NOPE']);

  r = await runCheck({ config, state: r.state, fetchImpl: fakeYahoo({ AAPL: dropping }), send, now, log: () => {} });
  assert.equal(sent.length, 1);
  assert.match(sent[0].subject, /^📉 AAPL: Usual pullback reached/);
  assert.ok(r.state.signals['AAPL:pullback']);

  r = await runCheck({ config, state: r.state, fetchImpl: fakeYahoo({ AAPL: dropping }), send, now, log: () => {} });
  assert.equal(sent.length, 1, 'no repeat while the signal stays on');

  r = await runCheck({ config, state: r.state, fetchImpl: fakeYahoo({ AAPL: quiet }), send, now, log: () => {} });
  assert.equal(r.state.signals['AAPL:pullback'], undefined, 're-armed after it cleared');
  r = await runCheck({ config, state: r.state, fetchImpl: fakeYahoo({ AAPL: dropping }), send, now, log: () => {} });
  assert.equal(sent.length, 2, 'alerts again on the next pullback');

  await runCheck({ config, state: r.state, fetchImpl: fakeYahoo({ AAPL: dropping }), send, now, force: true, log: () => {} });
  assert.equal(sent.length, 3, '--force re-sends current signals');
  await runCheck({ config: { ...config, fixed_levels: [{ symbol: 'aapl', above: 1 }] }, fetchImpl: fakeYahoo({ AAPL: quiet }), send, now, dryRun: true, log: () => {} });
  assert.equal(sent.length, 3, 'dry run sends nothing');
});

test('your own fixed levels also alert', async () => {
  const sent = [];
  const r = await runCheck({ config: { stocks: ['AAPL'], explain_with_ai: false, fixed_levels: [{ symbol: 'AAPL', above: 50 }] }, fetchImpl: fakeYahoo({ AAPL: history([0.004]) }), send: async (m) => sent.push(m), now: () => Date.now(), log: () => {} });
  assert.equal(r.alerts.length, 1);
  assert.match(sent[0].subject, /Above your level of 50/);
});

test('alerts include a short AI explanation from the agent when a Claude key is set', async () => {
  const dropping = history(Array(20).fill(-0.007));
  const yahoo = fakeYahoo({ AAPL: dropping });
  const claudeCalls = [];
  const fetchImpl = async (url, init) => {
    if (String(url).startsWith('https://api.anthropic.com/')) {
      const body = JSON.parse(init.body); claudeCalls.push(body);
      if (claudeCalls.length === 1) return Response.json({ stop_reason: 'tool_use', usage: {}, content: [{ type: 'tool_use', id: 'n', name: 'calculate', input: { expression: '1+1' } }] });
      return Response.json({ stop_reason: 'end_turn', usage: {}, content: [{ type: 'text', text: '- Dec 23 (Reuters): supplier warning.' }] });
    }
    return yahoo(url, init);
  };
  const sent = [];
  await runCheck({ config: { stocks: ['AAPL'] }, fetchImpl, apiKey: 'k', send: async (m) => sent.push(m), now: () => Date.now(), log: () => {} });
  assert.equal(claudeCalls.length, 2);
  assert.match(claudeCalls[0].messages[0].content, /alerts just fired[\s\S]*Usual pullback reached[\s\S]*no buy\/sell advice/);
  assert.ok(sent[0].lines.includes('- Dec 23 (Reuters): supplier warning.'));
  assert.ok(sent[0].lines.some((l) => /not advice/.test(l)));
});

test('Telegram sending uses the bot API and explains a refusal', async () => {
  const msg = buildMessage({ symbol: 'AAPL', name: 'Apple <Inc>', price: 180, currency: 'USD', change_pct: -2 }, computeLevels(history()), [{ id: 'pullback', direction: 'down', title: 'Usual pullback reached', detail: 'x' }], null);
  process.env.TELEGRAM_BOT_TOKEN = 'T'; process.env.TELEGRAM_CHAT_ID = '42';
  try {
    const calls = [];
    const ok = await notify(msg, { fetchImpl: async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return Response.json({ ok: true }); } });
    assert.deepEqual(ok, ['telegram']);
    assert.equal(calls[0].url, 'https://api.telegram.org/botT/sendMessage');
    assert.equal(calls[0].body.chat_id, '42');
    assert.match(calls[0].body.text, /Apple &lt;Inc&gt;/);
    await assert.rejects(notify(msg, { fetchImpl: async () => Response.json({ ok: false, description: 'chat not found' }) }), /chat not found.*pressed Start/);
  } finally { delete process.env.TELEGRAM_BOT_TOKEN; delete process.env.TELEGRAM_CHAT_ID; }
});

test('simulation: real history, pretend price, a SIMULATED alert, and nothing saved', async () => {
  const quiet = history([0.004, 0.004]);
  const sent = [];
  const send = async (m) => sent.push(m);
  const base = { config: { stocks: ['AAPL', 'MSFT'], explain_with_ai: false }, fetchImpl: fakeYahoo({ AAPL: quiet, MSFT: quiet }), send, now: () => Date.now(), log: () => {} };
  for (const scenario of ['drop', 'rise', 'bigday']) {
    const r = await runCheck({ ...base, simulate: { scenario, symbols: ['AAPL'] } });
    assert.equal(r.alerts.length, 1, scenario);
    assert.deepEqual(r.state.signals, {}, 'a simulation never marks an alert as sent');
  }
  assert.match(sent[0].subject, /^🧪 SIMULATED · 📉 AAPL: Usual pullback reached/);
  assert.match(sent[0].lines[0], /this price is pretend/);
  assert.match(sent[1].subject, /Usual rally reached/);
  assert.match(sent[2].subject, /Unusually big drop today/);
  assert.ok(sent.every((m) => !m.subject.includes('MSFT')), 'only the chosen stock');
});

test('pretendPrice moves the price just past the chosen level', () => {
  const L = computeLevels(history());
  const q = () => ({ price: (L.low_threshold + L.high_threshold) / 2, previous_close: 100, change_pct: 0 });
  assert.ok(pretendPrice(q(), L, 'drop').price < L.low_threshold);
  assert.ok(pretendPrice(q(), L, 'rise').price > L.high_threshold);
  assert.ok(pretendPrice(q(), L, 'bigday').change_pct <= -3);
});

test('the Chrome Test button path fires the real watch notification with a pretend price', async () => {
  const shown = [];
  const w = { id: 'w1', symbol: 'AAPL', name: 'Apple Inc.', condition: 'above', price: 260.1, currency: 'USD', lastPrice: 255 };
  assert.equal(await simulateWatch(w, (n) => shown.push(n)), 1);
  assert.match(shown[0].title, /^🧪 Test: 📈 AAPL is above 260.1/);
  assert.match(shown[0].message, /now 261.4 USD.*simulated price, not real/);
  assert.equal(await simulateWatch({ ...w, condition: 'below', price: 200 }, (n) => shown.push(n)), 1);
  assert.match(shown[1].title, /below 200/);
});
