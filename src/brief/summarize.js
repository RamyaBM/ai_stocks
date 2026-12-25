// Turns one day of AI Boop items into a short written brief.
// Engine order: Chrome's built-in on-device model (free, private) → Claude API (user's own key) → none.
// The Claude path streams JSON that must follow BRIEF_SCHEMA (schema.js), validates it and retries once.
import { CATEGORIES, CATEGORY_ORDER } from '../shared/config.js';
import { BRIEF_SCHEMA, validateBrief, parseReply, parsePartialJson, briefToMarkdown, readClaudeStream } from './schema.js';

// 0 = most important. Derived from config so new categories can't break sorting.
const PRIORITY = Object.fromEntries(CATEGORY_ORDER.map((c, i) => [c, i]));
const prio = (c) => PRIORITY[c] ?? CATEGORY_ORDER.length;

export function digestText(items, max = 70) {
  return [...items]
    .sort((a, b) => prio(a.category) - prio(b.category) || (b.score || 0) - (a.score || 0))
    .slice(0, max)
    .map((i) => `- [${CATEGORIES[i.category]?.label}] ${i.title} (${i.source}${i.meta ? ', ' + i.meta : ''}${i.status ? ', ' + i.status : ''})`)
    .join('\n');
}

/**
 * Always-available fallback: a structured brief built from the data itself (ranking, not generation).
 * Used when no AI engine is available so the button never dead-ends.
 */
export function quickSummary(items) {
  const rank = (i) => (prio(i.category) * -1000) + Math.min(i.score || 0, 999) + (i.alsoOn?.length || 0) * 150;
  const sorted = [...items].sort((a, b) => rank(b) - rank(a));
  const launches = sorted.filter((i) => i.category === 'launch').slice(0, 3);
  const news = sorted.filter((i) => i.category === 'breaking')
    .sort((a, b) => (b.alsoOn?.length || 0) - (a.alsoOn?.length || 0) || b.ts - a.ts).slice(0, 5 - launches.length);
  const top = [...launches, ...news];
  const outages = items.filter((i) => i.category === 'outage');
  const byScore = (a, b) => (b.score || 0) - (a.score || 0) || (b.ts || 0) - (a.ts || 0);
  const pick = (cat, n) => items.filter((i) => i.category === cat).sort(byScore).slice(0, n);
  const builders = [...pick('tools', 2), ...pick('research', 1), ...pick('opensource', 1)];
  const look = [...pick('trending', 2), ...pick('curators', 1)];
  const line = (i) => `- **${i.source}**: ${i.title}${i.alsoOn?.length ? ` (covered by ${i.alsoOn.length + 1} sources)` : ''}`;
  const lead = top[0] ? `The biggest story: **${top[0].title}** (${top[0].source}).` : 'A quiet stretch in AI.';
  return [
    lead,
    '## Top stories', ...(top.length ? top.map(line) : ['- Nothing major yet.']),
    '## Outages', ...(outages.length ? outages.map((i) => `- **${i.title.split(':')[0]}**: ${i.status === 'resolved' ? 'resolved ✓' : 'ongoing'}, ${i.title.split(':').slice(1).join(':').trim()}`) : ['- No major outages.']),
    '## For builders', ...(builders.length ? builders.map(line) : ['- No new releases or papers.']),
    '## Worth a look', ...(look.length ? look.map(line) : ['- Nothing trending right now.']),
  ].join('\n');
}

/** Options for Chrome's built-in Summarizer. Chrome asks callers to state the languages explicitly. */
export const SUMMARIZER_OPTIONS = {
  type: 'key-points', format: 'markdown', length: 'long',
  expectedInputLanguages: ['en'], expectedContextLanguages: ['en'], outputLanguage: 'en',
};

export async function summarizeDay(items, settings, onProgress = () => {}, onPartial = () => {}) {
  const provider = settings.aiProvider || 'auto';
  if (provider === 'off') throw Object.assign(new Error('AI summary is turned off in Settings'), { code: 'OFF' });
  const digest = digestText(items);

  if ((provider === 'auto' || provider === 'ondevice') && 'Summarizer' in self) {
    let summarizer;
    try {
      const availability = await self.Summarizer.availability(SUMMARIZER_OPTIONS);
      if (availability !== 'unavailable') {
        if (availability !== 'available') onProgress('Preparing Chrome\'s on-device AI (one-time download)…');
        summarizer = await self.Summarizer.create({
          ...SUMMARIZER_OPTIONS,
          sharedContext: 'A day of AI-industry news headlines: model launches, outages, breaking news, developer and infrastructure releases, research papers, trending discussions, open-source projects and curated posts.',
          monitor(m) { m.addEventListener('downloadprogress', (e) => onProgress(`Downloading on-device AI… ${Math.round(e.loaded * 100)}%`)); },
        });
        onProgress('Summarizing on your device…');
        let input = digest;
        // Stay inside the model's input budget.
        while (summarizer.inputQuota && (await summarizer.measureInputUsage(input)) > summarizer.inputQuota * 0.9) {
          input = input.split('\n').slice(0, -10).join('\n');
        }
        const text = await summarizer.summarize(input, { context: 'Most important launches first, then outages, then notable discussions. Only use facts from the headlines.' });
        return { engine: 'Chrome on-device AI (Gemini Nano) — nothing left your computer', text };
      }
    } catch (e) {
      if (provider === 'ondevice') throw e;
      // Expected on machines where the model isn't ready yet: fall back quietly (info, not a warning in chrome://extensions).
      console.info(`[AI Boop] on-device AI not usable right now (${e?.name || 'Error'}: ${e?.message || e}); falling back`);
    } finally {
      summarizer?.destroy?.();      // frees the model's memory, also after an error
    }
  }


  if ((provider === 'auto' || provider === 'claude') && settings.claudeApiKey) {
    onProgress('Asking Claude…');
    const r = await claudeBrief({ digest, apiKey: settings.claudeApiKey, onPartial, onStatus: onProgress });
    return { engine: `${modelLabel(r.model)} (your API key)`, text: r.markdown, json: r.value, attempts: r.attempts, latencyMs: r.latencyMs, usage: r.usage };
  }
  throw Object.assign(new Error('No AI engine available'), { code: 'NO_ENGINE' });
}

// ---------------------------------------------------------------------------------------------
// Claude: streamed, schema-checked JSON with one retry.

export const DEFAULT_CLAUDE_MODEL = 'claude-haiku-5-5';   // small, fast, cheap model

const modelLabel = (m = DEFAULT_CLAUDE_MODEL) =>
  /haiku/i.test(m) ? 'Claude Haiku' : /sonnet/i.test(m) ? 'Claude Sonnet' : /opus/i.test(m) ? 'Claude Opus' : m;

export const JSON_INSTRUCTIONS = `You write "AI Boop", a daily brief of what happened in the AI world, for a busy reader.
You get one day's headlines, each tagged with a category: [Launches], [Outages], [Breaking], [Dev & infra], [Papers], [Trending], [Open source] or [Curators].

Reply with ONE JSON object and nothing else: no markdown fence, no text before or after it.
It must follow this JSON Schema exactly:
${JSON.stringify(BRIEF_SCHEMA)}

What goes in each field:
- lead: one sentence about the single biggest story of the day.
- top_stories: 4-6 items (fewer only if the day is quiet), most important first, official launches before commentary.
- outages: one item per service problem, with status "ongoing" or "resolved"; an empty array if there were none.
- for_builders: 2-3 of the most useful dev/infra releases, open-source projects or papers.
- worth_a_look: 1-2 trending discussions or curator posts.
- name is the company, product or project; text is one plain sentence without markdown.
Only use facts from the headlines. Do not invent numbers, dates or details. Plain, friendly English.`;

/**
 * Model-agnostic core: asks a model for the brief as streamed JSON, validates it against BRIEF_SCHEMA,
 * and retries once (telling the model exactly what was wrong) if parsing or validation fails.
 *
 * call({ messages, onText }) must stream one reply and resolve with
 *   { text, stopReason: 'end' | 'max_tokens' | 'refusal', usage: { input_tokens, output_tokens }, model }.
 * messages use roles 'user' and 'assistant'.
 * onPartial(markdown, attempt) is called while text arrives, for live rendering.
 * Returns { value, markdown, attempts, log, usage, latencyMs, firstTokenMs, model }.
 * Throws an Error with .code = 'INVALID' (and .log, .usage) if both attempts fail.
 */
export async function structuredBrief({ digest, call, modelName, onPartial = () => {}, onStatus = () => {}, maxAttempts = 2, now = Date.now }) {
  const started = now();
  const usage = { input_tokens: 0, output_tokens: 0 };
  const log = [];          // one entry per attempt: { attempt, ok, errors, ms }
  let firstTokenMs = null, usedModel = modelName;
  const messages = [{ role: 'user', content: `Today's AI headlines:\n${digest}` }];

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const t0 = now();
    if (attempt > 1) onStatus('The reply didn\'t match the format, so the model is fixing it…');
    let lastPaint = 0;
    const r = await call({ messages: messages.map((m) => ({ ...m })), onText: (_d, full) => {
      if (firstTokenMs === null) firstTokenMs = now() - started;
      const t = now();
      if (t - lastPaint < 60) return;            // repaint at most ~16 times a second
      lastPaint = t;
      const partial = parsePartialJson(full);
      if (partial) onPartial(briefToMarkdown(partial), attempt);
    } });
    usage.input_tokens += r.usage?.input_tokens || 0;
    usage.output_tokens += r.usage?.output_tokens || 0;
    if (r.model) usedModel = r.model;

    if (r.stopReason === 'refusal') throw Object.assign(new Error('The model declined to summarize these headlines.'), { code: 'REFUSED', log, usage });
    let errors;
    if (r.stopReason === 'max_tokens') errors = ['The reply was cut off before the JSON was finished. Keep it shorter.'];
    else {
      const parsed = parseReply(r.text);
      errors = parsed.error ? [parsed.error] : validateBrief(parsed.value);
      if (!errors.length) {
        log.push({ attempt, ok: true, errors: [], ms: now() - t0 });
        const markdown = briefToMarkdown(parsed.value);
        onPartial(markdown, attempt);
        return { value: parsed.value, markdown, attempts: attempt, log, usage, latencyMs: now() - started, firstTokenMs, model: usedModel };
      }
    }
    log.push({ attempt, ok: false, errors, ms: now() - t0 });
    console.info(`[AI Boop] attempt ${attempt} failed validation:`, errors);

    // Retry once: show the model its own reply and the exact validation errors.
    const feedback = `Your reply did not pass validation:\n${errors.slice(0, 10).map((e) => `- ${e}`).join('\n')}\nReturn the corrected brief as ONE JSON object that follows the schema, with nothing else.`;
    if (r.text.trim()) messages.push({ role: 'assistant', content: r.text.trim() }, { role: 'user', content: feedback });
    else messages[messages.length - 1] = { role: 'user', content: `${messages[messages.length - 1].content}\n\n${feedback}` };
  }
  const last = log[log.length - 1];
  throw Object.assign(new Error(`The reply still didn't match the format after a retry (${last.errors[0]})`), { code: 'INVALID', log, usage, latencyMs: now() - started, firstTokenMs });
}

/** Claude: streamed, schema-checked JSON with one retry. */
export function claudeBrief({ digest, apiKey, model = DEFAULT_CLAUDE_MODEL, fetchImpl = fetch, ...rest }) {
  return structuredBrief({
    digest, modelName: model, ...rest,
    call: async ({ messages, onText }) => {
      const r = await streamClaude({ apiKey, model, messages, fetchImpl, onText });
      return { ...r, stopReason: r.stopReason === 'max_tokens' ? 'max_tokens' : r.stopReason === 'refusal' ? 'refusal' : 'end' };
    },
  });
}

async function streamClaude({ apiKey, model, messages, fetchImpl, onText }) {
  const res = await fetchImpl('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    signal: AbortSignal.timeout(120e3),      // never leave the spinner running forever
    headers: {
      'content-type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2026-10-21',
      'anthropic-beta': 'server-side-fallback-2026-07-01',
      'anthropic-dangerous-direct-browser-access': 'true',
    },
    body: JSON.stringify({
      model,
      max_tokens: 8192,            // room for the brief plus any internal reasoning; you pay only for what is used
      fallbacks: 'default',
      stream: true,
      system: JSON_INSTRUCTIONS,
      messages,
    }),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    const msg = data?.error?.message || `HTTP ${res.status}`;
    throw new Error(res.status === 401 ? 'Your Claude API key was rejected — check it in Settings.' : res.status === 429 ? 'Claude is rate-limiting this key — try again in a minute.' : msg);
  }
  if (!res.body) throw new Error('Claude sent no stream.');
  return readClaudeStream(res.body, onText);
}
