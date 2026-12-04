'use strict';


const EPHEMERAL = Object.freeze({ type: 'ephemeral' });

const WEB_SEARCH_TOOL = Object.freeze({ type: 'web_search_20250305', name: 'web_search', max_uses: 3 });
const WEB_SEARCH_TOOL_FILTERED = Object.freeze({ type: 'web_search_20260209', name: 'web_search', max_uses: 3 });
const FILTERED_SEARCH_MODELS = /^claude-(?:(?:fable|mythos)-.+|opus-(?:5-5|5|4-[6-8])|sonnet-(?:5-5|5|4-6))(?:-\d{8})?$/;

function webSearchTool(native) {
  return FILTERED_SEARCH_MODELS.test(String(native || '')) ? WEB_SEARCH_TOOL_FILTERED : WEB_SEARCH_TOOL;
}

const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);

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

function _passImage(part) {
  const src = part && part.source;
  if (src && src.type === 'base64' && IMAGE_TYPES.has(src.media_type) && typeof src.data === 'string' && src.data) {
    return { type: 'image', source: { type: 'base64', media_type: src.media_type, data: src.data } };
  }
  if (src && src.type === 'url' && /^https:\/\//i.test(String(src.url || ''))) return { type: 'image', source: { type: 'url', url: src.url } };
  return null;
}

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
  } catch { }
  return { type: 'tool_use', id: String(tc.id || ''), name: String((tc.function && tc.function.name) || ''), input };
}

function _toolResultContent(content) {
  if (typeof content === 'string') return content || '(empty)';
  const text = contentBlocks(content).filter((b) => b.type === 'text').map((b) => b.text).join('\n');
  return text || '(empty)';
}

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

function toAnthropicTools(tools) {
  return (Array.isArray(tools) ? tools : [])
    .filter((t) => t && t.type === 'function' && t.function && t.function.name)
    .map((t) => ({
      name: t.function.name,
      description: t.function.description || '',
      input_schema: t.function.parameters || { type: 'object', properties: {} },
    }));
}

function normalizeUsage(u) {
  if (!u) return null;
  const read = Number(u.cache_read_input_tokens) || 0;
  const written = Number(u.cache_creation_input_tokens) || 0;
  const out = {
    prompt_tokens: (Number(u.input_tokens) || 0) + read + written,
    completion_tokens: Number(u.output_tokens) || 0,
    prompt_tokens_details: { cached_tokens: read },
  };
  if (written) out.prompt_tokens_details.cache_write_tokens = written;
  const searches = Number(u.server_tool_use && u.server_tool_use.web_search_requests) || 0;
  if (searches) out.web_search_requests = searches;
  return out;
}

const USAGE_FIELDS = ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'];

function addUsage(total, u) {
  if (!u) return total;
  if (!total) return { ...u };
  const out = { ...total };
  for (const k of USAGE_FIELDS) if (u[k] != null || out[k] != null) out[k] = (Number(out[k]) || 0) + (Number(u[k]) || 0);
  const searches = (Number(total.server_tool_use && total.server_tool_use.web_search_requests) || 0)
    + (Number(u.server_tool_use && u.server_tool_use.web_search_requests) || 0);
  if (searches) out.server_tool_use = { ...(out.server_tool_use || {}), web_search_requests: searches };
  return out;
}

function textOf(message) {
  return ((message && message.content) || []).filter((b) => b && b.type === 'text').map((b) => b.text).join('');
}

const FINISH = { tool_use: 'tool_calls', max_tokens: 'length', end_turn: 'stop', stop_sequence: 'stop', refusal: 'content_filter' };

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

function citedPages(citations) {
  const out = [];
  for (const c of citations || []) {
    if (c && c.type === 'web_search_result_location' && c.url) out.push({ url: c.url, title: c.title || c.url });
  }
  return out;
}

function trailingSpace(text) {
  const m = /[ \t]+$/.exec(text);
  return m ? [text.slice(0, m.index), m[0]] : [text, ''];
}

function citeMarks(numbers) {
  return (numbers || []).map((n) => `[${n}]`).join('');
}

function searchResultSources(content) {
  const out = [];
  for (const b of content || []) {
    if (!b || b.type !== 'web_search_tool_result' || !Array.isArray(b.content)) continue;
    for (const r of b.content) {
      if (r && r.type === 'web_search_result' && r.url) out.push({ url: r.url, title: r.title || r.url });
    }
  }
  return out;
}

module.exports = {
  WEB_SEARCH_TOOL, WEB_SEARCH_TOOL_FILTERED, webSearchTool, addUsage, imageBlock, contentBlocks, systemBlocks, toAnthropic, toAnthropicTools,
  normalizeUsage, textOf, toOpenAiCompletion, citedPages, citeMarks, trailingSpace, searchResultSources,
};
