'use strict';


const { TOKENS } = require('./config');

const HISTORY_MAX_CONTENT_ITEMS = 40;

function sanitizeContentArray(content) {
  const parts = [];
  for (const p of content.slice(0, HISTORY_MAX_CONTENT_ITEMS)) {
    if (!p || typeof p !== 'object') continue;
    if (p.type === 'text' && typeof p.text === 'string') {
      parts.push({ type: 'text', text: p.text });
    } else if (p.type === 'image_url' && p.image_url && typeof p.image_url.url === 'string'
               && p.image_url.url.length <= TOKENS.screenCaptureMaxBytes) {
      parts.push({ type: 'image_url', image_url: p.image_url });
    } else if (p.type === 'image' && JSON.stringify(p).length <= TOKENS.screenCaptureMaxBytes) {
      parts.push(p);
    }
  }
  return parts;
}

function sanitizeHistory(history) {
  if (!Array.isArray(history) || history.length === 0) return [];
  return history
    .filter(m => m && (m.role === 'user' || m.role === 'assistant'))
    .slice(-TOKENS.historyMaxMessages)
    .map((m) => {
      if (typeof m.content === 'string') return { role: m.role, content: m.content };
      if (Array.isArray(m.content)) return { role: m.role, content: sanitizeContentArray(m.content) };
      return { role: m.role, content: String(m.content || '') };
    })
    .filter(m => typeof m.content === 'string' || m.content.length > 0);
}

module.exports = { sanitizeHistory, sanitizeContentArray, HISTORY_MAX_CONTENT_ITEMS };
