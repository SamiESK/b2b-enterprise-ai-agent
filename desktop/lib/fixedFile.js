'use strict';

const BLOCK = /\[FILE\][\s\S]*?\[\/FILE\]/;

function fixedSpec(file) {
  const spec = file && file.fixed === true ? file.spec : null;
  return spec && typeof spec === 'object' && !Array.isArray(spec) ? spec : null;
}

function withFixedFile(text, file) {
  const t = String(text == null ? '' : text);
  const spec = fixedSpec(file);
  return spec ? t.replace(BLOCK, () => `[FILE]${JSON.stringify(spec)}[/FILE]`) : t;
}

function keepInSaved(file, ...conversations) {
  if (!fixedSpec(file)) return false;
  let changed = false;
  for (const list of conversations) {
    const last = Array.isArray(list) ? list[list.length - 1] : null;
    if (!last || last.role !== 'assistant' || typeof last.content !== 'string') continue;
    const next = withFixedFile(last.content, file);
    if (next !== last.content) { last.content = next; changed = true; }
  }
  return changed;
}

module.exports = { fixedSpec, withFixedFile, keepInSaved };
