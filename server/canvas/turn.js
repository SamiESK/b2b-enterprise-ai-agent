'use strict';

const OPEN = '[CANVAS]';
const CLOSE = '[/CANVAS]';

function holdBack() {
  let pending = '';
  let inBlock = false;
  let block = '';
  let found = false;
  let closed = false;
  const push = (text) => {
    let s = pending + String(text == null ? '' : text);
    pending = '';
    let out = '';
    while (s) {
      if (inBlock) {
        const at = s.indexOf(CLOSE);
        if (at === -1) {
          const keep = _tailPrefix(s, CLOSE);
          block += s.slice(0, s.length - keep);
          pending = s.slice(s.length - keep);
          return out;
        }
        block += s.slice(0, at);
        inBlock = false;
        closed = true;
        s = s.slice(at + CLOSE.length);
        continue;
      }
      const at = s.indexOf(OPEN);
      if (at === -1) {
        const keep = _tailPrefix(s, OPEN);
        out += s.slice(0, s.length - keep);
        pending = s.slice(s.length - keep);
        return out;
      }
      out += s.slice(0, at);
      found = true; inBlock = true; block = ''; closed = false;
      s = s.slice(at + OPEN.length);
    }
    return out;
  };
  const end = () => {
    const rest = inBlock ? '' : pending;
    if (inBlock) block += pending;
    pending = '';
    return rest;
  };
  return { push, end, block: () => (found ? block : null), closed: () => closed };
}

function _tailPrefix(s, word) {
  for (let n = Math.min(word.length - 1, s.length); n > 0; n--) {
    if (s.endsWith(word.slice(0, n))) return n;
  }
  return 0;
}

function _json(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  try { return JSON.parse(s); } catch { }
  try { return require('../jsonRepair').repairModelJson(s); } catch { return null; }
}

function context(doc) {
  const head = 'CANVAS: the person has a document open in the canvas beside this chat. A request to write, change, shorten, add to or fix "the document", "it" or a part of it means this document. Change it in place: do not make a [FILE] for it and do not paste the document into your answer. Put the change in one block at the end of your answer and keep the answer itself to one or two short lines:\n'
    + '[CANVAS]{"note":"what you changed, in a few words","edits":[{"heading":"exact heading text","text":"the whole new section in Markdown, its heading line included"}]}[/CANVAS]\n'
    + 'Other edits: {"after":"heading","text":"a new section"} adds a section after that one, {"end":true,"text":"..."} adds one at the end, and "text":"" removes a section. For a change across the whole document, or to write it from scratch, send {"note":"...","document":"the whole document in Markdown"} instead of "edits". Write in Markdown (# headings, - lists, | tables |). JSON strings must be valid: escape quotes and write line breaks as \\n. If the request is not about the document, answer normally with no block.';
  if (!doc) return `\n\n${head}\nThe canvas is empty (no version yet).`;
  return `\n\n${head}\n--- CANVAS DOCUMENT, version ${doc.version} ---\n${doc.content}\n--- END OF CANVAS DOCUMENT ---`;
}

async function forTurn({ company, userId, conversationId, canvas } = {}, deps = {}) {
  if (!canvas || typeof canvas !== 'object' || canvas.open !== true) return null;
  if (!company || !company.id || !userId || typeof conversationId !== 'string' || !conversationId) return null;
  const features = deps.features || require('../companyFeatures');
  const store = deps.store || require('./store');
  const log = deps.logger || require('../logger');
  let on = false;
  try { on = await features.isOn(company.id, 'canvas'); } catch { on = false; }
  if (!on) return null;
  let doc;
  try { doc = await store.latest(userId, conversationId); } catch (e) {
    log.warn('canvas', `document not read: ${e && e.message}`);
    return null;
  }
  const seen = doc ? doc.version : 0;
  const hb = holdBack();
  let finished = false;
  const turn = {
    version: seen,
    context: context(doc),
    push: hb.push,
    end: hb.end,
    hasChange: () => hb.block() != null,
    async apply() {
      const raw = hb.block();
      if (raw == null) return null;
      const lim = store.limits();
      if (!hb.closed()) {
        log.warn('canvas', 'change refused: the block was not closed');
        return { ok: false, why: 'the answer stopped before the change was complete', version: seen };
      }
      const change = _json(raw);
      const D = require('./document');
      const r = change ? D.applyChange(doc ? doc.content : '', change, { maxChars: lim.maxChars }) : { ok: false, why: 'the change could not be read' };
      if (!r.ok) {
        log.warn('canvas', `change refused: ${r.why}`);
        return { ok: false, why: r.why, version: seen };
      }
      if (r.same) return { ok: true, same: true, version: seen, note: r.note };
      try {
        const saved = await store.save({
          userId, companyId: company.id, conversationId, content: r.content, by: 'agent', note: r.note, baseVersion: seen,
        });
        log.info('canvas', `version ${saved.version} saved by the agent (${saved.chars} chars${saved.dropped ? `, ${saved.dropped} old version(s) dropped` : ''})`);
        return { ok: true, version: saved.version, note: r.note, content: saved.content, by: 'agent', at: saved.at, dropped: saved.dropped, maxVersions: saved.maxVersions };
      } catch (e) {
        const why = e && e.code === 'canvas_changed' ? 'the document was changed while the answer was written'
          : (e && e.code === 'canvas_too_large' ? e.message.replace(/ Nothing was saved\.$/, '') : 'it could not be saved');
        log.warn('canvas', `change not saved: ${e && e.message}`);
        return { ok: false, why, version: seen };
      }
    },
    async finish(send) {
      if (finished) return '';
      finished = true;
      const rest = hb.end();
      const result = await turn.apply();
      const text = rest + answerLine(result);
      if (text) send({ type: 'chunk', content: text });
      if (result && result.ok && !result.same) {
        send({ type: 'canvas_updated', canvas: {
          version: result.version, note: result.note, content: result.content, by: 'agent', at: result.at,
          dropped: result.dropped || 0, droppedNote: require('./store').droppedNote(result),
        } });
      }
      return text;
    },
  };
  return turn;
}

function answerLine(result) {
  if (!result) return '';
  if (!result.ok) return `\n\nThe canvas was not changed: ${result.why}. It is still at version ${result.version}.`;
  if (result.same) return `\n\nThe canvas is unchanged (version ${result.version}).`;
  const dropped = require('./store').droppedNote(result);
  return `\n\nCanvas, version ${result.version}: ${(result.note || 'updated').replace(/[.\s]+$/, '')}.${dropped ? ` ${dropped}` : ''}`;
}

module.exports = { OPEN, CLOSE, holdBack, context, forTurn, answerLine };
