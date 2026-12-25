// The Daily Brief's structured-output contract: the JSON schema the model must follow,
// a validator for it, a tolerant parser for half-received JSON (for streaming),
// and the Server-Sent Events reader for the Claude streaming API.
// Pure functions only, so the tests and the benchmark script can use them outside Chrome.

/** JSON Schema (draft 2020-12) for one Daily Brief. Also sent to the model in the prompt. */
export const BRIEF_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  title: 'AIBoopDailyBrief',
  type: 'object',
  additionalProperties: false,
  required: ['lead', 'top_stories', 'outages', 'for_builders', 'worth_a_look'],
  properties: {
    lead: { type: 'string', minLength: 1, maxLength: 300, description: 'One sentence: the single biggest story of the day.' },
    top_stories: { type: 'array', minItems: 1, maxItems: 6, items: { $ref: '#/$defs/story' }, description: 'Most important first; official launches before commentary.' },
    outages: { type: 'array', maxItems: 5, items: { $ref: '#/$defs/outage' }, description: 'Empty when there were no outages.' },
    for_builders: { type: 'array', maxItems: 3, items: { $ref: '#/$defs/story' } },
    worth_a_look: { type: 'array', maxItems: 2, items: { $ref: '#/$defs/story' } },
  },
  $defs: {
    story: {
      type: 'object',
      additionalProperties: false,
      required: ['name', 'text'],
      properties: {
        name: { type: 'string', minLength: 1, maxLength: 60, description: 'Company, product or project the bullet is about.' },
        text: { type: 'string', minLength: 1, maxLength: 300, description: 'One sentence, plain text, no markdown.' },
      },
    },
    outage: {
      type: 'object',
      additionalProperties: false,
      required: ['service', 'status', 'text'],
      properties: {
        service: { type: 'string', minLength: 1, maxLength: 60 },
        status: { enum: ['ongoing', 'resolved'] },
        text: { type: 'string', minLength: 1, maxLength: 300 },
      },
    },
  },
};

const TOP_KEYS = BRIEF_SCHEMA.required;

/**
 * Checks a parsed value against BRIEF_SCHEMA.
 * Returns a list of human-readable errors (empty = valid). The messages are written so they can be
 * sent straight back to the model on the retry.
 */
export function validateBrief(v) {
  const errors = [];
  if (!v || typeof v !== 'object' || Array.isArray(v)) return ['The reply must be one JSON object.'];
  for (const k of Object.keys(v)) if (!TOP_KEYS.includes(k)) errors.push(`Unexpected key "${k}". Allowed keys: ${TOP_KEYS.join(', ')}.`);
  for (const k of TOP_KEYS) if (!(k in v)) errors.push(`Missing required key "${k}".`);

  const str = (path, s, max) => {
    if (typeof s !== 'string') errors.push(`${path} must be a string.`);
    else if (!s.trim()) errors.push(`${path} must not be empty.`);
    else if (s.length > max) errors.push(`${path} is ${s.length} characters; the limit is ${max}.`);
  };
  const objectWith = (path, o, keys) => {
    if (!o || typeof o !== 'object' || Array.isArray(o)) { errors.push(`${path} must be an object with keys ${keys.join(', ')}.`); return false; }
    for (const k of Object.keys(o)) if (!keys.includes(k)) errors.push(`${path} has unexpected key "${k}".`);
    return true;
  };
  const list = (key, min, max, each) => {
    if (!(key in v)) return;
    const a = v[key];
    if (!Array.isArray(a)) { errors.push(`${key} must be an array.`); return; }
    if (a.length < min) errors.push(`${key} has ${a.length} items; it needs at least ${min}.`);
    if (a.length > max) errors.push(`${key} has ${a.length} items; the maximum is ${max}.`);
    a.forEach((x, i) => each(`${key}[${i}]`, x));
  };
  const story = (p, o) => { if (objectWith(p, o, ['name', 'text'])) { str(`${p}.name`, o.name, 60); str(`${p}.text`, o.text, 300); } };
  const outage = (p, o) => {
    if (!objectWith(p, o, ['service', 'status', 'text'])) return;
    str(`${p}.service`, o.service, 60);
    if (o.status !== 'ongoing' && o.status !== 'resolved') errors.push(`${p}.status must be "ongoing" or "resolved".`);
    str(`${p}.text`, o.text, 300);
  };

  if ('lead' in v) str('lead', v.lead, 300);
  list('top_stories', 1, 6, story);
  list('outages', 0, 5, outage);
  list('for_builders', 0, 3, story);
  list('worth_a_look', 0, 2, story);
  return errors;
}

/** Removes a ```json … ``` fence if the model wrapped its reply in one. */
export function stripFence(text) {
  const t = text.trim();
  const m = t.match(/^```(?:json)?\s*\n?([\s\S]*?)\n?```\s*$/i);
  if (m) return m[1].trim();
  return t.replace(/^```(?:json)?\s*\n?/i, '');   // an opening fence with no closing one yet (still streaming)
}

/** Parses a complete reply. Returns { value } or { error } with a message fit for the retry. */
export function parseReply(text) {
  const body = stripFence(text);
  if (!body) return { error: 'The reply was empty. Return the JSON object.' };
  try { return { value: JSON.parse(body) }; } catch (e) { return { error: `The reply is not valid JSON (${e.message}). Return only the JSON object, with no text before or after it.` }; }
}

// Closes whatever strings, arrays and objects are still open, so a prefix of JSON becomes parseable.
function closeJson(s) {
  const stack = [];
  let inStr = false, esc = false;
  for (const ch of s) {
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
    } else if (ch === '"') inStr = true;
    else if (ch === '{' || ch === '[') stack.push(ch);
    else if (ch === '}' || ch === ']') stack.pop();
  }
  let out = s;
  if (inStr) { if (esc) out = out.slice(0, -1); out += '"'; }
  out = out.replace(/[\s,]+$/, '');
  return out + stack.reverse().map((c) => (c === '{' ? '}' : ']')).join('');
}

/**
 * Best-effort parse of a JSON reply that is still arriving, for live rendering.
 * Returns the most complete object it can make from the prefix, or null.
 * Never used for validation: only the finished reply is validated.
 */
export function parsePartialJson(text) {
  const body = stripFence(text);
  const start = body.indexOf('{');
  if (start < 0) return null;
  const s = body.slice(start);
  // Trim from the end until the closed-up prefix parses (a half-written key or number won't).
  for (let end = s.length, tries = 0; end > 0 && tries < 400; end--, tries++) {
    try {
      const v = JSON.parse(closeJson(s.slice(0, end)));
      return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
    } catch { /* keep trimming */ }
  }
  return null;
}

/** Turns a (possibly partial) brief into the markdown the page and "Copy brief" already understand. */
export function briefToMarkdown(b) {
  if (!b) return '';
  const ok = (x) => x && typeof x === 'object';
  const storyLine = (s) => ok(s) && (s.name || s.text) ? `- ${s.name ? `**${s.name}**` : ''}${s.name && s.text ? ': ' : ''}${s.text || ''}` : null;
  const outageLine = (o) => ok(o) && (o.service || o.text) ? `- **${o.service || ''}**${o.status ? ` (${o.status === 'resolved' ? 'resolved ✓' : 'ongoing'})` : ''}${o.text ? ': ' + o.text : ''}` : null;
  const section = (title, arr, line, empty) => {
    if (!Array.isArray(arr)) return [];
    const lines = arr.map(line).filter(Boolean);
    return [`## ${title}`, ...(lines.length ? lines : empty ? [empty] : [])];
  };
  return [
    typeof b.lead === 'string' ? b.lead : '',
    ...section('Top stories', b.top_stories, storyLine),
    ...section('Outages', b.outages, outageLine, '- No major outages.'),
    ...section('For builders', b.for_builders, storyLine),
    ...section('Worth a look', b.worth_a_look, storyLine),
  ].filter((l) => l !== '').join('\n');
}

/**
 * Reads a Claude Messages streaming response (Server-Sent Events).
 * Calls onText(delta) for each piece of text and resolves with the final message summary.
 */
export async function readClaudeStream(body, onText = () => {}) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = '', text = '', stopReason = null, usage = { input_tokens: 0, output_tokens: 0 }, model = null;
  const handle = (block) => {
    let data = '';
    for (const line of block.split('\n')) if (line.startsWith('data:')) data += line.slice(5).trimStart();
    if (!data) return;
    let ev; try { ev = JSON.parse(data); } catch { return; }
    if (ev.type === 'message_start') {
      model = ev.message?.model || null;
      Object.assign(usage, ev.message?.usage || {});
    } else if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta') {
      text += ev.delta.text; onText(ev.delta.text, text);
    } else if (ev.type === 'message_delta') {
      if (ev.delta?.stop_reason) stopReason = ev.delta.stop_reason;
      if (ev.usage) Object.assign(usage, ev.usage);
    } else if (ev.type === 'error') {
      throw new Error(ev.error?.message || 'The stream reported an error.');
    }
  };
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf = (buf + decoder.decode(value, { stream: true })).replace(/\r\n/g, '\n');   // CRLF may be split across chunks
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) { handle(buf.slice(0, i)); buf = buf.slice(i + 2); }
  }
  if (buf.trim()) handle(buf);
  return { text, stopReason, usage, model };
}
