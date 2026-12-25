// Gemini Flash as a second engine for the same structured brief: same prompt, same schema,
// same validation and single retry (structuredBrief), only the transport differs.
// Used by the benchmark script; the extension UI still uses Claude.
import { structuredBrief, JSON_INSTRUCTIONS } from './summarize.js';

export const DEFAULT_GEMINI_MODEL = 'gemini-3.8-flash';

/** Reads Gemini's streamGenerateContent?alt=sse response. */
export async function readGeminiStream(body, onText = () => {}) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = '', text = '', finish = null, usage = { input_tokens: 0, output_tokens: 0 }, model = null;
  const handle = (block) => {
    let data = '';
    for (const line of block.split('\n')) if (line.startsWith('data:')) data += line.slice(5).trimStart();
    if (!data) return;
    let ev; try { ev = JSON.parse(data); } catch { return; }
    if (ev.error) throw new Error(ev.error.message || 'Gemini reported an error.');
    if (ev.modelVersion) model = ev.modelVersion;
    const c = ev.candidates?.[0];
    for (const part of c?.content?.parts || []) {
      if (part.thought || typeof part.text !== 'string') continue;   // skip thought summaries
      text += part.text; onText(part.text, text);
    }
    if (c?.finishReason) finish = c.finishReason;
    if (ev.promptFeedback?.blockReason) finish = 'SAFETY';
    const u = ev.usageMetadata;
    if (u) usage = {
      input_tokens: u.promptTokenCount || 0,
      // Gemini bills thinking tokens as output, so count them in.
      output_tokens: (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0),
    };
  };
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf = (buf + decoder.decode(value, { stream: true })).replace(/\r\n/g, '\n');   // CRLF may be split across chunks
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) { handle(buf.slice(0, i)); buf = buf.slice(i + 2); }
  }
  if (buf.trim()) handle(buf);
  const stopReason = finish === 'MAX_TOKENS' ? 'max_tokens' : ['SAFETY', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'RECITATION'].includes(finish) ? 'refusal' : 'end';
  return { text, stopReason, usage, model, finish };
}

async function streamGemini({ apiKey, model, messages, fetchImpl, onText }) {
  const res = await fetchImpl(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`, {
    method: 'POST',
    signal: AbortSignal.timeout(120e3),
    headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: JSON_INSTRUCTIONS }] },
      contents: messages.map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })),
      // Same prompt-only JSON contract as Claude (no native JSON mode), so the comparison is fair.
      // Gemini counts thinking tokens against this limit, hence the extra room.
      generationConfig: { maxOutputTokens: 8192 },
    }),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    const msg = (Array.isArray(data) ? data[0] : data)?.error?.message || `HTTP ${res.status}`;
    throw new Error(res.status === 400 && /API key/i.test(msg) ? 'Your Gemini API key was rejected.' : res.status === 429 ? 'Gemini is rate-limiting this key — try again in a minute.' : msg);
  }
  if (!res.body) throw new Error('Gemini sent no stream.');
  return readGeminiStream(res.body, onText);
}

/** Gemini Flash: streamed, schema-checked JSON with one retry. */
export function geminiBrief({ digest, apiKey, model = DEFAULT_GEMINI_MODEL, fetchImpl = fetch, ...rest }) {
  return structuredBrief({ digest, modelName: model, ...rest, call: ({ messages, onText }) => streamGemini({ apiKey, model, messages, fetchImpl, onText }) });
}
