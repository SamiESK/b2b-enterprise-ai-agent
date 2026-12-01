'use strict';

/**
 * llmProviders/anthropicFormat.js — QuickMind's request shapes in Anthropic's
 * Messages API form, and Anthropic's answers back in QuickMind's (ADR 0022).
 *
 * Everything upstream speaks the OpenAI chat format that OpenRouter takes:
 * a system string, user/assistant messages whose content is a string or an
 * array of {type:'text'} / {type:'image_url'} parts, and for the tool loops
 * assistant tool_calls answered by role:'tool' messages. This turns that into
 * Messages API params, and a Messages API answer into the OpenAI shape the tool
 * loops read. Pure: no I/O, so every rule here is tested directly.
 *
 * Shapes follow the official SDK's types (@anthropic-ai/sdk).
 */

const EPHEMERAL = Object.freeze({ type: 'ephemeral' });

// The basic web search tool. The newer version (dynamic filtering) only runs
// on some models and adds a code-execution step; a quick lookup wants neither.
const WEB_SEARCH_TOOL = Object.freeze({ type: 'web_search_20250305', name: 'web_search', max_uses: 3 });

const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);

/** An image_url's URL as an Anthropic image block, or null when it is neither
 *  a supported data URL nor an https URL. */
function imageBlock(url) {
  const s = String(url || '');
  const m = /^data:(image\/[a-z+.-]+);base64,([\s\S]+)$/i.exec(s);
  if (m) {
    let type = m[1].toLowerCase();
    if (type === 'image/jpg') type = 'image/jpeg';
    if (!IMAGE_TYPES.has(type)) return null;
    return { type: 'image', source: { type: 'base64', media_type: type, data: m[2] } };
  }
  if (/^https:\/\//i.test(s)) return { type: 'image', source: { type: 'url', url: s } };
  return null;
}

// An Anthropic-style image block already in the history (routes/ai.js keeps
// them): passed on only in the two shapes the API takes.
function _passImage(part) {
  const src = part && part.source;
  if (src && src.type === 'base64' && IMAGE_TYPES.has(src.media_type) && typeof src.data === 'string' && src.data) {
    return { type: 'image', source: { type: 'base64', media_type: src.media_type, data: src.data } };
  }
  if (src && src.type === 'url' && /^https:\/\//i.test(String(src.url || ''))) return { type: 'image', source: { type: 'url', url: src.url } };
  return null;
}

/** OpenAI-format message content as Anthropic content blocks. Empty text and
 *  unknown parts are dropped (the API refuses empty text blocks). */
function contentBlocks(content) {
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
  if (!Array.isArray(content)) {
    const s = content == null ? '' : String(content);
    return s ? [{ type: 'text', text: s }] : [];
  }
  const out = [];
  for (const part of content) {
    if (typeof part === 'string') { if (part) out.push({ type: 'text', text: part }); continue; }
    if (!part || typeof part !== 'object') continue;
    if (part.type === 'text' && typeof part.text === 'string' && part.text) out.push({ type: 'text', text: part.text });
    else if (part.type === 'image_url') { const b = imageBlock(part.image_url && part.image_url.url); if (b) out.push(b); }
    else if (part.type === 'image') { const b = _passImage(part); if (b) out.push(b); }
  }
  return out;
}

/** The system prompt as `system` blocks, cache breakpoint after the part that
 *  never changes ([stable, ...variable], as openrouterClient takes it).
 *  undefined when there is no system prompt. */
function systemBlocks(systemPrompt) {
  const parts = (Array.isArray(systemPrompt) ? systemPrompt : [systemPrompt])
    .filter((t) => typeof t === 'string' && t.length > 0);
  if (!parts.length) return undefined;
  return parts.map((text, i) => (i === 0 ? { type: 'text', text, cache_control: EPHEMERAL } : { type: 'text', text }));
}

function _toolUse(tc) {
  let input = {};
  try {
    const parsed = JSON.parse((tc.function && tc.function.arguments) || '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) input = parsed;
  } catch { /* the tool validates what it gets */ }
  return { type: 'tool_use', id: String(tc.id || ''), name: String((tc.function && tc.function.name) || ''), input };
}

function _toolResultContent(content) {
  if (typeof content === 'string') return content || '(empty)';
  const text = contentBlocks(content).filter((b) => b.type === 'text').map((b) => b.text).join('\n');
  return text || '(empty)';
}

/**
 * OpenAI-format messages as Messages API params: { system, messages }.
 *
 *  - role:'system' messages join the system prompt (the tool loops put theirs
 *    first in the list);
 *  - assistant tool_calls become tool_use blocks, and role:'tool' answers
 *    become tool_result blocks in ONE user turn, as the API requires;
 *  - a message left with no content is dropped (the API refuses empty ones);
 *  - a history that starts with the assistant gets a placeholder user turn
 *    first, since the API requires the first message to be the user's;
 *  - `cacheAt` (an index into `messages`) carries a cache breakpoint, so a
 *    conversation's prefix is reused next turn. Without it only the system
 *    prompt is cached: a one-off message never repeats, and writing it to the
 *    cache costs more than sending it.
 */
function toAnthropic({ system, messages = [], cacheAt } = {}) {
  const sys = [];
  const out = [];
  let marked = null;
  const last = messages.length - 1;
  const markAt = Number.isInteger(cacheAt) ? Math.max(0, Math.min(cacheAt, last)) : -1;

  messages.forEach((m, i) => {
    if (!m) return;
    if (m.role === 'system') {
      const t = typeof m.content === 'string' ? m.content : contentBlocks(m.content).filter((b) => b.type === 'text').map((b) => b.text).join('\n');
      if (t) sys.push(t);
      return;
    }
    if (m.role === 'tool') {
      const block = { type: 'tool_result', tool_use_id: String(m.tool_call_id || ''), content: _toolResultContent(m.content) };
      const prev = out[out.length - 1];
      if (prev && prev.role === 'user' && prev._toolResults) prev.content.push(block);
      else out.push({ role: 'user', content: [block], _toolResults: true });
      if (i === markAt) marked = out[out.length - 1];
      return;
    }
    const role = m.role === 'assistant' ? 'assistant' : 'user';
    const content = contentBlocks(m.content);
    if (role === 'assistant' && Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) if (tc && tc.function) content.push(_toolUse(tc));
    }
    if (!content.length) return;
    out.push({ role, content });
    if (i === markAt) marked = out[out.length - 1];
  });

  if (out.length && out[0].role !== 'user') out.unshift({ role: 'user', content: [{ type: 'text', text: '(earlier in this conversation)' }] });

  if (marked) {
    const blocks = marked.content;
    blocks[blocks.length - 1] = { ...blocks[blocks.length - 1], cache_control: EPHEMERAL };
  }
  for (const m of out) delete m._toolResults;

  const extra = sys.join('\n\n');
  const base = Array.isArray(system) ? system : [system];
  const allSystem = extra ? [...base.filter((t) => typeof t === 'string' && t), extra] : system;
  return { system: systemBlocks(allSystem), messages: out };
}

/** OpenAI function tools as Messages API tools. */
function toAnthropicTools(tools) {
  return (Array.isArray(tools) ? tools : [])
    .filter((t) => t && t.type === 'function' && t.function && t.function.name)
    .map((t) => ({
      name: t.function.name,
      description: t.function.description || '',
      input_schema: t.function.parameters || { type: 'object', properties: {} },
    }));
}

/** Anthropic usage in the shape usageMeter reads (OpenRouter's): prompt tokens
 *  include cached ones, and cached_tokens says how many were cache reads. */
function normalizeUsage(u) {
  if (!u) return null;
  const read = Number(u.cache_read_input_tokens) || 0;
  const written = Number(u.cache_creation_input_tokens) || 0;
  return {
    prompt_tokens: (Number(u.input_tokens) || 0) + read + written,
    completion_tokens: Number(u.output_tokens) || 0,
    prompt_tokens_details: { cached_tokens: read },
  };
}

/** The text of a Messages API answer: every text block, in order. */
function textOf(message) {
  return ((message && message.content) || []).filter((b) => b && b.type === 'text').map((b) => b.text).join('');
}

const FINISH = { tool_use: 'tool_calls', max_tokens: 'length', end_turn: 'stop', stop_sequence: 'stop', refusal: 'content_filter' };

/** A Messages API answer in the OpenAI chat-completion shape the tool loops
 *  read: choices[0].message.{content, tool_calls}, finish_reason, usage. */
function toOpenAiCompletion(message, modelId) {
  const toolCalls = ((message && message.content) || [])
    .filter((b) => b && b.type === 'tool_use')
    .map((b) => ({ id: b.id, type: 'function', function: { name: b.name, arguments: JSON.stringify(b.input || {}) } }));
  return {
    model: modelId,
    choices: [{
      index: 0,
      message: { role: 'assistant', content: textOf(message), ...(toolCalls.length ? { tool_calls: toolCalls } : {}) },
      finish_reason: FINISH[message && message.stop_reason] || 'stop',
    }],
    usage: normalizeUsage(message && message.usage),
  };
}

/** Web-search citations on one text block, as url_citation annotations spanning
 *  that block's place in the whole answer [start, end). */
function citationAnnotations(citations, start, end) {
  const out = [];
  for (const c of citations || []) {
    if (!c || c.type !== 'web_search_result_location' || !c.url) continue;
    out.push({ type: 'url_citation', url_citation: { url: c.url, title: c.title || c.url, start_index: start, end_index: end } });
  }
  return out;
}

module.exports = {
  WEB_SEARCH_TOOL, imageBlock, contentBlocks, systemBlocks, toAnthropic, toAnthropicTools,
  normalizeUsage, textOf, toOpenAiCompletion, citationAnnotations,
};
