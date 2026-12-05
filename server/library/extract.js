'use strict';

const path = require('path');
const { Worker } = require('worker_threads');
const { librarySettings } = require('./settings');
const N = require('./normalize');

const EXTRACTOR_VERSION = 1;
const WORKER_FILE = path.join(__dirname, 'extractWorker.js');

class ExtractError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function runWorker(job, { settings = librarySettings(), file = WORKER_FILE } = {}) {
  return new Promise((resolve, reject) => {
    const limits = { maxPages: settings.maxPages, maxChars: settings.maxChars };
    const buffer = Uint8Array.from(job.buffer);
    let worker;
    try {
      worker = new Worker(file, {
        workerData: { job: { buffer, name: job.name, mime: job.mime }, limits },
        transferList: [buffer.buffer],
        resourceLimits: { maxOldGenerationSizeMb: settings.extractMemoryMb, maxYoungGenerationSizeMb: 64, stackSizeMb: 4 },
      });
    } catch (e) { reject(new ExtractError('failed', `the reader could not start (${e.message})`)); return; }
    let settled = false;
    const done = (fn, v) => { if (settled) return; settled = true; clearTimeout(timer); worker.terminate().catch(() => {}); fn(v); };
    const timer = setTimeout(() => done(reject, new ExtractError('too_large', `reading took longer than ${Math.round(settings.extractTimeoutMs / 1000)} seconds`)), settings.extractTimeoutMs);
    worker.on('message', (m) => {
      if (m && m.ok) done(resolve, m.result);
      else done(reject, new ExtractError((m && m.status) || 'failed', (m && m.error) || 'the file could not be read'));
    });
    worker.on('error', (e) => done(reject, e && e.code === 'ERR_WORKER_OUT_OF_MEMORY'
      ? new ExtractError('too_large', `reading it needs more than ${settings.extractMemoryMb} MB of memory`)
      : new ExtractError('failed', `the file could not be read (${String(e && e.message || e).slice(0, 160)})`)));
    worker.on('exit', (code) => done(reject, new ExtractError('failed', `the reader stopped (${code})`)));
  });
}

async function extractDocument({ buffer, name, mime }, { settings = librarySettings(), file } = {}) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || '');
  if (!buf.length) throw new ExtractError('empty', 'the file is empty');
  if (buf.length > settings.maxFileBytes) throw new ExtractError('too_large', `the file is larger than ${Math.round(settings.maxFileBytes / 1048576)} MB`);
  const r = await runWorker({ buffer: buf, name, mime }, { settings, file });
  const parts = (r.parts || []).map((p) => ({ locator: p.locator || {}, text: N.clean(p.text) })).filter((p) => p.text);
  const chars = parts.reduce((a, p) => a + p.text.length, 0);
  if (chars > settings.maxChars) throw new ExtractError('too_large', `the file has more than ${settings.maxChars} characters of text`);
  return { kind: r.kind, pages: r.pages || null, parts, chars };
}

module.exports = { extractDocument, runWorker, ExtractError, EXTRACTOR_VERSION, WORKER_FILE };
