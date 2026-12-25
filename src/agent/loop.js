// The agent loop. Every LLM call carries the whole conversation so far:
//   query → LLM response (with tool calls) → tool results → LLM response → … → final answer.
// Uses Claude's native tool use. Emits an event for every step so the page can show the reasoning chain.
import { runTool, toolSpecs } from './tools.js';

export const AGENT_MODEL = 'claude-haiku-5-5';
export const MAX_TURNS = 8;

export const systemPrompt = (today) => `You are Boop, a careful stock research agent inside the AI Boop Chrome extension. Today is ${today}.
You cannot know live prices, recent news, or the future, and you make arithmetic mistakes, so:
- Use the tools for every price, date, news item and calculation. Never invent or estimate a number; every number in your answer must come from a tool result.
- Use find_ticker when you are not sure of a ticker symbol.
- Use calculate for ALL math, even simple percentages.
- Before each tool call, write ONE short sentence saying what you will do next and why.
- If a tool returns an error, read it and fix your call; do not repeat the same failing call.
- Finish with a short, clear answer (bullets are fine), mention dates and sources, and say which numbers came from which tool.
- You give information, not investment advice; add a one-line reminder of that when you discuss buying or selling.`;

/**
 * Runs the agent on one question.
 * onEvent receives, in order:
 *   { type: 'llm', turn, text, toolCalls: [{id, name, input}], stopReason, messagesSent, usage, ms }
 *   { type: 'tool', turn, id, name, input, ok, result | error, ms }
 *   { type: 'final', text, turns, usage, ms }
 * Returns { answer, messages, events, usage }.
 */
export async function runAgent({ question, apiKey, model = AGENT_MODEL, ctx, fetchImpl = fetch, onEvent = () => {}, maxTurns = MAX_TURNS, today = new Date().toISOString().slice(0, 10), signal }) {
  const started = Date.now();
  const messages = [{ role: 'user', content: question }];
  const events = [];
  const usage = { input_tokens: 0, output_tokens: 0 };
  const emit = (e) => { events.push(e); onEvent(e); };

  for (let turn = 1; ; turn++) {
    const last = turn >= maxTurns;
    if (last) {
      // Added to the latest user turn (the tool results), so user and assistant turns still alternate.
      const note = { type: 'text', text: 'You have used all your tool steps. Give your best final answer now from the tool results above, without calling more tools.' };
      const prev = messages.at(-1);
      if (Array.isArray(prev.content)) prev.content.push(note); else prev.content = [{ type: 'text', text: prev.content }, note];
    }
    const t0 = Date.now();
    const data = await callClaude({ apiKey, model, messages, fetchImpl, signal, toolChoice: last ? { type: 'none' } : { type: 'auto' }, today });
    usage.input_tokens += data.usage?.input_tokens || 0;
    usage.output_tokens += data.usage?.output_tokens || 0;

    const text = (data.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
    const toolCalls = (data.content || []).filter((b) => b.type === 'tool_use').map(({ id, name, input }) => ({ id, name, input }));
    emit({ type: 'llm', turn, text, toolCalls, stopReason: data.stop_reason, messagesSent: messages.length, usage: data.usage, ms: Date.now() - t0 });

    // The assistant turn goes back into the history exactly as received (text + tool_use blocks).
    messages.push({ role: 'assistant', content: data.content });

    if (data.stop_reason === 'refusal') throw new Error('The model declined to answer this question.');
    if (!toolCalls.length || data.stop_reason !== 'tool_use') {
      if (data.stop_reason === 'max_tokens' && !text) throw new Error('The model ran out of room before answering. Try a narrower question.');
      emit({ type: 'final', text: text || '(The model ended without a written answer.)', turns: turn, usage, ms: Date.now() - started });
      return { answer: text, messages, events, usage };
    }

    // Run every requested tool and send all results back in one user turn.
    const results = [];
    for (const call of toolCalls) {
      if (signal?.aborted) throw new DOMException('Stopped', 'AbortError');
      const t1 = Date.now();
      const r = await runTool(call.name, call.input, ctx);
      emit({ type: 'tool', turn, id: call.id, name: call.name, input: call.input, ...r, ms: Date.now() - t1 });
      results.push({ type: 'tool_result', tool_use_id: call.id, content: JSON.stringify(r.ok ? r.result : { error: r.error }), ...(r.ok ? {} : { is_error: true }) });
    }
    messages.push({ role: 'user', content: results });
  }
}

async function callClaude({ apiKey, model, messages, fetchImpl, signal, toolChoice, today }) {
  const res = await fetchImpl('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    signal: signal || AbortSignal.timeout(90e3),
    headers: {
      'content-type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2026-10-21',
      'anthropic-dangerous-direct-browser-access': 'true',
    },
    body: JSON.stringify({ model, max_tokens: 4096, system: systemPrompt(today), tools: toolSpecs(), tool_choice: toolChoice, messages }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = data?.error?.message || `HTTP ${res.status}`;
    throw new Error(res.status === 401 ? 'Your Claude API key was rejected. Check it in AI Boop Settings.' : res.status === 429 ? 'Claude is rate-limiting this key. Wait a minute and try again.' : msg);
  }
  return data;
}

// ------------------------------------------------------------------------------------------------
/** A readable log of one run, for the repository (LLM text, every tool call and result, final answer). */
export function toMarkdownLog({ question, events, model = AGENT_MODEL, when = new Date() }) {
  const out = [`# Agent run: ${question}`, '', `- When: ${when.toISOString().replace('T', ' ').slice(0, 16)} UTC`, `- Model: ${model}`];
  const final = events.find((e) => e.type === 'final');
  const tools = events.filter((e) => e.type === 'tool');
  out.push(`- LLM calls: ${events.filter((e) => e.type === 'llm').length} · tool calls: ${tools.length} (${[...new Set(tools.map((t) => t.name))].join(', ') || 'none'})`);
  if (final) out.push(`- Tokens: ${final.usage.input_tokens} in / ${final.usage.output_tokens} out · total time ${(final.ms / 1000).toFixed(1)} s`);
  out.push('', `## Query`, '', question, '');
  for (const e of events) {
    if (e.type === 'llm') {
      out.push(`## LLM call ${e.turn} (sent ${e.messagesSent} message${e.messagesSent === 1 ? '' : 's'} of history, ${(e.ms / 1000).toFixed(1)} s)`, '');
      if (e.text && !e.toolCalls.length) out.push('**LLM response:** the final answer (below).', '');
      else if (e.text) out.push('**LLM response:**', '', e.text, '');
      for (const c of e.toolCalls) out.push(`**Tool call:** \`${c.name}(${JSON.stringify(c.input)})\``, '');
    } else if (e.type === 'tool') {
      const body = JSON.stringify(e.ok ? e.result : { error: e.error }, null, 2);
      out.push(`**Tool result** from \`${e.name}\` (${e.ok ? 'ok' : 'ERROR'}, ${e.ms} ms):`, '', '```json', body.length > 40000 ? body.slice(0, 40000) + '\n… (truncated: over 40,000 characters)' : body, '```', '');
    } else if (e.type === 'final') {
      out.push('## Final answer', '', e.text, '');
    }
  }
  return out.join('\n');
}
