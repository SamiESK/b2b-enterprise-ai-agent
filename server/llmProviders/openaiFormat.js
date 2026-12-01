'use strict';

/**
 * llmProviders/openaiFormat.js — request bodies and answer shapes for a user's
 * own OpenAI key (ADR 0022, phase 2). Pure: no I/O.
 *
 * QuickMind's messages are already in OpenAI's chat format (OpenRouter takes
 * the same), so most of this is removing what OpenRouter accepts and OpenAI
 * does not: its routing and privacy fields, Anthropic cache markers on content
 * parts, Anthropic-style image blocks. Web search runs through the Responses
 * API (its `web_search` tool), which takes a different input shape.
 *
 * Field names follow the official SDK's types (openai-node).
 */

const STOP_TURN_MARKERS = ['\nUSER:', '\nASSISTANT:'];

// A reasoning model's token cap covers its thinking too. Below this, a small
// cap (a tool round's 1024) can go entirely on thinking and return nothing,
// which reads exactly like "nothing to do". Only what is generated is billed.
const REASONING_MIN_TOKENS = 4096;

function _cap(native, maxTokens) {
  return isReasoningModel(native) ? Math.max(maxTokens || 0, REASONING_MIN_TOKENS) : maxTokens;
}

/** Reasoning models (o-series, the GPT-5 and GPT-6 families) take
 *  reasoning_effort, and neither `stop` nor `max_tokens`; their system prompt
 *  is a developer message. */
function isReasoningModel(native) {
  const s = String(native || '');
  return /^(o\d|gpt-[56])/i.test(s) && !/-chat/i.test(s);
}

function _dataUrlOf(part) {
  const src = part && part.source;
  if (src && src.type === 'base64' && typeof src.media_type === 'string' && typeof src.data === 'string' && src.data) {
    return `data:${src.media_type};base64,${src.data}`;
  }
  if (src && src.type === 'url' && /^https:\/\//i.test(String(src.url || ''))) return src.url;
  return null;
}

/** User content for Chat Completions: a string, or text / image_url parts
 *  with nothing but the fields OpenAI takes. */
function chatContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return content == null ? '' : String(content);
  const parts = [];
  for (const p of content) {
    if (typeof p === 'string') { if (p) parts.push({ type: 'text', text: p }); continue; }
    if (!p || typeof p !== 'object') continue;
    if (p.type === 'text' && typeof p.text === 'string' && p.text) parts.push({ type: 'text', text: p.text });
    else if (p.type === 'image_url' && p.image_url && typeof p.image_url.url === 'string' && p.image_url.url) {
      const detail = p.image_url.detail;
      parts.push({ type: 'image_url', image_url: { url: p.image_url.url, ...(detail ? { detail } : {}) } });
    } else if (p.type === 'image') {
      const url = _dataUrlOf(p);
      if (url) parts.push({ type: 'image_url', image_url: { url } });
    }
  }
  return parts;
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return content == null ? '' : String(content);
  return content.map((p) => (typeof p === 'string' ? p : (p && p.type === 'text' && typeof p.text === 'string' ? p.text : ''))).join('');
}

function systemText(system) {
  return (Array.isArray(system) ? system : [system]).filter((t) => typeof t === 'string' && t.length > 0).join('');
}

/** Chat Completions messages: the system prompt first, then the conversation,
 *  tool calls and tool results kept as they are. Empty messages are dropped. */
function chatMessages({ system, messages = [], native }) {
  const sysRole = isReasoningModel(native) ? 'developer' : 'system';
  const out = [];
  const sys = systemText(system);
  if (sys) out.push({ role: sysRole, content: sys });
  for (const m of messages) {
    if (!m) continue;
    if (m.role === 'system') {
      const t = textOf(m.content);
      if (t) out.push({ role: sysRole, content: t });
    } else if (m.role === 'tool') {
      out.push({ role: 'tool', tool_call_id: String(m.tool_call_id || ''), content: textOf(m.content) || '(empty)' });
    } else if (m.role === 'assistant') {
      const msg = { role: 'assistant', content: textOf(m.content) || null };
      if (Array.isArray(m.tool_calls) && m.tool_calls.length) {
        msg.tool_calls = m.tool_calls.filter((tc) => tc && tc.function).map((tc) => ({
          id: String(tc.id || ''), type: 'function',
          function: { name: String(tc.function.name || ''), arguments: String(tc.function.arguments || '{}') },
        }));
      }
      if (msg.content || (msg.tool_calls && msg.tool_calls.length)) out.push(msg);
    } else {
      const c = chatContent(m.content);
      if (typeof c === 'string' ? c : c.length) out.push({ role: 'user', content: c });
    }
  }
  return out;
}

/**
 * A Chat Completions body. `effort` is sent only to reasoning models; `stop`
 * only to the others (reasoning models refuse it). `store: false` keeps the
 * conversation out of OpenAI's stored completions.
 */
function chatBody({ native, system, messages, maxTokens, stream = false, stop = false, tools, effort }) {
  const body = { model: native, messages: chatMessages({ system, messages, native }), max_completion_tokens: _cap(native, maxTokens), store: false };
  if (stream) { body.stream = true; body.stream_options = { include_usage: true }; }
  if (isReasoningModel(native)) { if (effort) body.reasoning_effort = effort; } else if (stop) body.stop = STOP_TURN_MARKERS;
  if (Array.isArray(tools) && tools.length) { body.tools = tools; body.tool_choice = 'auto'; }
  return body;
}

/** The conversation as Responses API input (easy input messages). */
function responsesInput(messages = []) {
  const out = [];
  for (const m of messages) {
    if (!m || m.role === 'system' || m.role === 'tool') continue;
    if (m.role === 'assistant') {
      const t = textOf(m.content);
      if (t) out.push({ role: 'assistant', content: t });
      continue;
    }
    const c = chatContent(m.content);
    if (typeof c === 'string') { if (c) out.push({ role: 'user', content: c }); continue; }
    const parts = c.map((p) => (p.type === 'text'
      ? { type: 'input_text', text: p.text }
      : { type: 'input_image', image_url: p.image_url.url, detail: p.image_url.detail || 'auto' }));
    if (parts.length) out.push({ role: 'user', content: parts });
  }
  return out;
}

/**
 * A streaming Responses API body with OpenAI's own web search tool. `store:
 * false` matters here: the Responses API stores every response for 30 days
 * unless told not to.
 */
function responsesBody({ native, system, messages, maxTokens, effort }) {
  const instructions = systemText(system);
  const systemInMessages = (messages || []).filter((m) => m && m.role === 'system').map((m) => textOf(m.content)).filter(Boolean);
  const all = [instructions, ...systemInMessages].filter(Boolean).join('\n\n');
  return {
    model: native,
    ...(all ? { instructions: all } : {}),
    input: responsesInput(messages),
    stream: true,
    store: false,
    max_output_tokens: _cap(native, maxTokens),
    tools: [{ type: 'web_search' }],
    ...(isReasoningModel(native) && effort ? { reasoning: { effort } } : {}),
  };
}

/** Chat Completions usage, kept to the fields usageMeter reads. */
function chatUsage(u) {
  if (!u) return null;
  return {
    prompt_tokens: Number(u.prompt_tokens) || 0,
    completion_tokens: Number(u.completion_tokens) || 0,
    prompt_tokens_details: { cached_tokens: Number(u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens) || 0 },
  };
}

/** Responses API usage in the same shape. */
function responsesUsage(u) {
  if (!u) return null;
  return {
    prompt_tokens: Number(u.input_tokens) || 0,
    completion_tokens: Number(u.output_tokens) || 0,
    prompt_tokens_details: { cached_tokens: Number(u.input_tokens_details && u.input_tokens_details.cached_tokens) || 0 },
  };
}

/** A Responses API url_citation, its offsets moved from its own text part to
 *  the whole answer, in the annotation shape the citation collector reads. */
function responsesCitation(annotation, base = 0) {
  if (!annotation || annotation.type !== 'url_citation' || !annotation.url) return null;
  const s = Number(annotation.start_index);
  const e = Number(annotation.end_index);
  return {
    type: 'url_citation',
    url_citation: {
      url: annotation.url,
      title: annotation.title || annotation.url,
      ...(Number.isFinite(s) && Number.isFinite(e) ? { start_index: base + s, end_index: base + e } : {}),
    },
  };
}

module.exports = {
  STOP_TURN_MARKERS, REASONING_MIN_TOKENS, isReasoningModel, chatContent, textOf, chatMessages, chatBody,
  responsesInput, responsesBody, chatUsage, responsesUsage, responsesCitation,
};
