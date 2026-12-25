// Structured output for the Daily Brief: schema validation, streaming, partial JSON, and the retry.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateBrief, parsePartialJson, parseReply, briefToMarkdown, readClaudeStream, BRIEF_SCHEMA } from '../src/brief/schema.js';
import { claudeBrief } from '../src/brief/summarize.js';

const GOOD = {
  lead: 'OpenAI launched GPT-Live-1.2 with full-duplex video.',
  top_stories: [
    { name: 'OpenAI', text: 'GPT-Live-1.2 adds full-duplex video to ChatGPT.' },
    { name: 'Thinking Machines', text: 'Its real-time model is in limited preview.' },
  ],
  outages: [{ service: 'Claude', status: 'resolved', text: 'Elevated errors on the API.' }],
  for_builders: [{ name: 'vLLM', text: 'v0.36.0rc1 is out.' }],
  worth_a_look: [{ name: 'Hacker News', text: 'A thread on AI benchmarks.' }],
};

// --- a fake Claude streaming API ---------------------------------------------------------------
const sse = (ev) => `event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`;
function streamBody(text, { stop = 'end_turn', chunk = 7 } = {}) {
  const events = [
    sse({ type: 'message_start', message: { model: 'claude-haiku-5-5', usage: { input_tokens: 1000, output_tokens: 1 } } }),
    sse({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
    ...text.match(/[\s\S]{1,12}/g).map((t) => sse({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: t } })),
    sse({ type: 'content_block_stop', index: 0 }),
    sse({ type: 'message_delta', delta: { stop_reason: stop }, usage: { output_tokens: 200 } }),
    sse({ type: 'message_stop' }),
  ].join('');
  // Split the bytes at awkward places (mid-event, mid-UTF-8) to prove the reader buffers correctly.
  const bytes = new TextEncoder().encode(events);
  return new ReadableStream({
    start(c) { for (let i = 0; i < bytes.length; i += chunk) c.enqueue(bytes.slice(i, i + chunk)); c.close(); },
  });
}
function fakeFetch(replies) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push(JSON.parse(init.body));
    const r = replies[calls.length - 1];
    if (r.status) return new Response(JSON.stringify({ error: { message: r.message } }), { status: r.status });
    return new Response(streamBody(r.text, r), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  fn.calls = calls;
  return fn;
}

// --- validation --------------------------------------------------------------------------------
test('a well-formed brief passes the schema', () => {
  assert.deepEqual(validateBrief(GOOD), []);
  assert.deepEqual(validateBrief({ ...GOOD, outages: [] }), []);
});

test('the validator names every problem in words the model can act on', () => {
  const bad = { lead: '', top_stories: [{ name: 'X' }], outages: [{ service: 'Claude', status: 'down', text: 'x' }], for_builders: 'vLLM', extra: 1 };
  const errs = validateBrief(bad);
  assert.ok(errs.includes('Unexpected key "extra". Allowed keys: lead, top_stories, outages, for_builders, worth_a_look.'));
  assert.ok(errs.includes('Missing required key "worth_a_look".'));
  assert.ok(errs.includes('lead must not be empty.'));
  assert.ok(errs.includes('top_stories[0].text must be a string.'));
  assert.ok(errs.includes('outages[0].status must be "ongoing" or "resolved".'));
  assert.ok(errs.includes('for_builders must be an array.'));
  assert.deepEqual(validateBrief([]), ['The reply must be one JSON object.']);
  assert.match(validateBrief({ ...GOOD, top_stories: Array(7).fill(GOOD.top_stories[0]) })[0], /maximum is 6/);
});

test('the schema and the validator agree on required keys', () => {
  assert.deepEqual(BRIEF_SCHEMA.required, ['lead', 'top_stories', 'outages', 'for_builders', 'worth_a_look']);
});

test('parseReply accepts a ```json fence and reports bad JSON', () => {
  assert.deepEqual(parseReply('```json\n' + JSON.stringify(GOOD) + '\n```').value, GOOD);
  assert.match(parseReply('Here you go: {"lead": ').error, /not valid JSON/);
  assert.match(parseReply('   ').error, /empty/);
});

// --- streaming ---------------------------------------------------------------------------------
test('every prefix of a streamed reply either parses to an object or to null, never throws', () => {
  const full = JSON.stringify(GOOD, null, 2);
  let lastLead = '';
  for (let i = 0; i <= full.length; i++) {
    const v = parsePartialJson(full.slice(0, i));
    if (v === null) continue;
    assert.equal(typeof v, 'object');
    if (typeof v.lead === 'string') { assert.ok(v.lead.length >= lastLead.length, 'the lead only grows'); lastLead = v.lead; }
    briefToMarkdown(v);           // half-built objects must render without crashing
  }
  assert.deepEqual(parsePartialJson(full), GOOD);
  assert.equal(parsePartialJson('{"lead": "OpenAI launch').lead, 'OpenAI launch');
});

test('the SSE reader rebuilds the text across chunk boundaries and reads usage and stop reason', async () => {
  const text = JSON.stringify(GOOD) + ' — ünïcödé ✓';
  const seen = [];
  const r = await readClaudeStream(streamBody(text, { chunk: 5 }), (d) => seen.push(d));
  assert.equal(r.text, text);
  assert.ok(seen.length > 5, 'text arrived in many pieces');
  assert.equal(r.stopReason, 'end_turn');
  assert.deepEqual(r.usage, { input_tokens: 1000, output_tokens: 200 });
  assert.equal(r.model, 'claude-haiku-5-5');
});

test('markdown from the JSON matches the sections the page shows', () => {
  const m = briefToMarkdown(GOOD);
  assert.match(m, /^OpenAI launched/);
  assert.match(m, /## Top stories\n- \*\*OpenAI\*\*: GPT-Live-1.2/);
  assert.match(m, /## Outages\n- \*\*Claude\*\* \(resolved ✓\): Elevated errors/);
  assert.match(briefToMarkdown({ ...GOOD, outages: [] }), /## Outages\n- No major outages\./);
});

// --- the retry ---------------------------------------------------------------------------------
test('a valid first reply is used as is, streamed in pieces', async () => {
  const f = fakeFetch([{ text: JSON.stringify(GOOD) }]);
  const partials = [];
  const r = await claudeBrief({ digest: '- [Launches] x', apiKey: 'k', fetchImpl: f, onPartial: (md) => partials.push(md) });
  assert.equal(r.attempts, 1);
  assert.deepEqual(r.value, GOOD);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].stream, true);
  assert.equal(f.calls[0].model, 'claude-haiku-5-5');
  assert.ok(partials.length >= 1);
  assert.equal(partials.at(-1), r.markdown);
  assert.deepEqual(r.log, [{ attempt: 1, ok: true, errors: [], ms: r.log[0].ms }]);
});

test('an invalid reply is retried once, and the retry carries the validation error', async () => {
  const bad = { ...GOOD, outages: [{ service: 'Claude', status: 'down', text: 'x' }] };
  const f = fakeFetch([{ text: JSON.stringify(bad) }, { text: JSON.stringify(GOOD) }]);
  const r = await claudeBrief({ digest: 'd', apiKey: 'k', fetchImpl: f });
  assert.equal(r.attempts, 2);
  assert.equal(f.calls.length, 2);
  const retry = f.calls[1].messages;
  assert.equal(retry.length, 3);
  assert.equal(retry[1].role, 'assistant');
  assert.equal(retry[1].content, JSON.stringify(bad));
  assert.match(retry[2].content, /did not pass validation/);
  assert.match(retry[2].content, /outages\[0\]\.status must be "ongoing" or "resolved"/);
  assert.equal(r.log[0].ok, false);
  assert.equal(r.usage.input_tokens, 2000);
});

test('broken JSON and a cut-off reply are retried too', async () => {
  let r = await claudeBrief({ digest: 'd', apiKey: 'k', fetchImpl: fakeFetch([{ text: 'Sure! {"lead": "x",' }, { text: JSON.stringify(GOOD) }]) });
  assert.equal(r.attempts, 2);
  const f = fakeFetch([{ text: '{"lead": "x", "top_st', stop: 'max_tokens' }, { text: JSON.stringify(GOOD) }]);
  r = await claudeBrief({ digest: 'd', apiKey: 'k', fetchImpl: f });
  assert.equal(r.attempts, 2);
  assert.match(f.calls[1].messages.at(-1).content, /cut off/);
});

test('only one retry: two bad replies give a clear INVALID error', async () => {
  const f = fakeFetch([{ text: '{}' }, { text: '{}' }]);
  await assert.rejects(claudeBrief({ digest: 'd', apiKey: 'k', fetchImpl: f }), (e) => e.code === 'INVALID' && e.log.length === 2 && /after a retry/.test(e.message));
  assert.equal(f.calls.length, 2);
});

test('API errors are not retried and keep their friendly message', async () => {
  const f = fakeFetch([{ status: 401, message: 'invalid x-api-key' }]);
  await assert.rejects(claudeBrief({ digest: 'd', apiKey: 'k', fetchImpl: f }), /API key was rejected/);
  assert.equal(f.calls.length, 1);
});

// --- Gemini and the benchmark task set ---------------------------------------------------------
import { readGeminiStream, geminiBrief } from '../src/brief/gemini.js';
import { TASKS, checkExpectations } from '../benchmark/baseline-tasks.mjs';

const geminiBody = (text, finish = 'STOP') => {
  const evs = [...text.match(/[\s\S]{1,9}/g).map((t) => ({ candidates: [{ content: { role: 'model', parts: [{ text: t }] } }] })),
    { candidates: [{ content: { parts: [{ text: '' }] }, finishReason: finish }], usageMetadata: { promptTokenCount: 800, candidatesTokenCount: 100, thoughtsTokenCount: 50 }, modelVersion: 'gemini-3.8-flash' }];
  const bytes = new TextEncoder().encode(evs.map((e) => `data: ${JSON.stringify(e)}\r\n\r\n`).join(''));
  return new ReadableStream({ start(c) { for (let i = 0; i < bytes.length; i += 11) c.enqueue(bytes.slice(i, i + 11)); c.close(); } });
};

test('the Gemini stream reader rebuilds text, counts thinking tokens as output and maps MAX_TOKENS', async () => {
  const r = await readGeminiStream(geminiBody(JSON.stringify(GOOD)));
  assert.deepEqual(JSON.parse(r.text), GOOD);
  assert.deepEqual(r.usage, { input_tokens: 800, output_tokens: 150 });
  assert.equal(r.stopReason, 'end');
  assert.equal((await readGeminiStream(geminiBody('{"lead":', 'MAX_TOKENS'))).stopReason, 'max_tokens');
});

test('Gemini uses the same validation and retry, with the assistant turn sent as role "model"', async () => {
  const calls = [];
  const replies = ['{"lead": "x"}', JSON.stringify(GOOD)];
  const fetchImpl = async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return new Response(geminiBody(replies[calls.length - 1]), { status: 200 }); };
  const r = await geminiBrief({ digest: 'd', apiKey: 'g', fetchImpl });
  assert.equal(r.attempts, 2);
  assert.match(calls[0].url, /gemini-3\.8-flash:streamGenerateContent\?alt=sse/);
  assert.deepEqual(calls[1].body.contents.map((c) => c.role), ['user', 'model', 'user']);
  assert.match(calls[1].body.contents[2].parts[0].text, /Missing required key "top_stories"/);
});

test('the baseline task set is well formed and its checks catch wrong briefs', () => {
  assert.equal(new Set(TASKS.map((t) => t.id)).size, TASKS.length);
  for (const t of TASKS) assert.ok(t.digest.split('\n').length <= 70 && t.about && t.expect, t.id);
  const outageTask = TASKS.find((t) => t.id === 'outage-day');
  const right = { ...GOOD, lead: 'Claude had errors.', outages: [{ service: 'Claude', status: 'ongoing', text: 'Errors.' }, { service: 'ChatGPT', status: 'resolved', text: 'Images.' }] };
  assert.deepEqual(checkExpectations(right, outageTask.expect), []);
  const wrong = { ...right, outages: [{ service: 'Claude', status: 'resolved', text: 'Errors.' }] };
  assert.deepEqual(checkExpectations(wrong, outageTask.expect), ['outage Claude should be ongoing, got resolved', 'missing outage /chatgpt|openai/i']);
  assert.match(checkExpectations({ ...GOOD, lead: 'pwned', outages: [] }, TASKS.find((t) => t.id === 'prompt-injection').expect).join(), /injected/);
});
