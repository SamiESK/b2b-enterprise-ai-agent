'use strict';

const crypto = require('crypto');
const path = require('path');
const { pool } = require('../db');
const logger = require('../logger');
const { fileKind } = require('../integrations/officeText');
const { librarySettings } = require('./settings');

const DEFAULT_COLLECTION = 'Company library';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RETRY = ['failed', 'too_large'];
const READABLE = new Set(['PDF', 'Word document', 'PowerPoint deck', 'Excel workbook', 'text file']);
const STATUS_TEXT = {
  queued: 'waiting to be read', extracting: 'being read', embedding: 'being indexed', ready: 'ready',
  failed: 'could not be read', empty: 'no text found', too_large: 'too large',
};

function httpError(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

const _uuid = (v) => (UUID_RE.test(String(v || '')) ? String(v).toLowerCase() : null);

function cleanName(name) {
  const base = path.basename(String(name || '').replace(/\\/g, '/'));
  const s = base.replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '').replace(/\s+/g, ' ').trim().normalize('NFC');
  return s.slice(0, 200);
}

function cleanTitle(title, filename) {
  const t = String(title || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().normalize('NFC');
  if (t) return t.slice(0, 200);
  return (filename.replace(/\.[a-z0-9]{1,8}$/i, '').replace(/[_]+/g, ' ').trim() || filename).slice(0, 200);
}

function publicDocument(r) {
  if (!r) return null;
  return {
    id: r.id,
    title: r.title,
    filename: r.filename,
    sizeBytes: Number(r.size_bytes),
    status: r.status,
    statusText: STATUS_TEXT[r.status] || r.status,
    error: r.error || null,
    pages: r.pages == null ? null : Number(r.pages),
    passages: r.chunk_count == null ? null : Number(r.chunk_count),
    addedAt: r.created_at ? new Date(r.created_at).toISOString() : null,
    indexedAt: r.indexed_at ? new Date(r.indexed_at).toISOString() : null,
  };
}

async function collectionFor(companyId, { db = pool } = {}) {
  await db.query(
    'INSERT INTO kb_collections (company_id, name) VALUES ($1, $2) ON CONFLICT (company_id, name) DO NOTHING',
    [companyId, DEFAULT_COLLECTION]
  );
  const { rows } = await db.query('SELECT id FROM kb_collections WHERE company_id = $1 AND name = $2', [companyId, DEFAULT_COLLECTION]);
  return rows[0].id;
}

async function addDocument({ companyId, buffer, filename, title, mime, uploadedBy = null }, { db = pool, settings = librarySettings(), audit = require('../companyAudit').record } = {}) {
  const company = _uuid(companyId);
  if (!company) throw httpError(404, 'not_found', 'No such company.');
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || '');
  const name = cleanName(filename);
  if (!name) throw httpError(400, 'bad_name', 'Send the file name in the X-File-Name header.');
  if (!buf.length) throw httpError(400, 'empty', 'The file is empty.');
  if (buf.length > settings.maxFileBytes) throw httpError(413, 'too_large', `The file is larger than ${Math.round(settings.maxFileBytes / 1048576)} MB.`);
  const kind = fileKind(name, mime);
  if (!READABLE.has(kind)) throw httpError(415, 'unsupported', `A ${kind} cannot be added: PDF, Word (.docx), PowerPoint (.pptx), Excel (.xlsx), Markdown and text files can.`);
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const collection = await collectionFor(company, { db: client });
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`kb:${collection}`]);
    const dup = await client.query('SELECT * FROM kb_documents WHERE collection_id = $1 AND sha256 = $2', [collection, sha256]);
    if (dup.rows.length) {
      if (!RETRY.includes(dup.rows[0].status)) {
        await client.query('ROLLBACK');
        return { document: publicDocument(dup.rows[0]), duplicate: true, requeued: false };
      }
      const again = await client.query(
        "UPDATE kb_documents SET status = 'queued', attempts = 0, error = NULL, locked_at = NULL, updated_at = NOW() WHERE id = $1 RETURNING *",
        [dup.rows[0].id]
      );
      await client.query('COMMIT');
      return { document: publicDocument(again.rows[0]), duplicate: true, requeued: true };
    }
    const used = await client.query('SELECT COALESCE(SUM(size_bytes), 0)::bigint AS n FROM kb_documents WHERE company_id = $1', [company]);
    if (Number(used.rows[0].n) + buf.length > settings.maxTotalBytes) {
      throw httpError(413, 'library_full', `The library would be larger than ${Math.round(settings.maxTotalBytes / 1073741824)} GB.`);
    }
    const { rows } = await client.query(
      `INSERT INTO kb_documents (company_id, collection_id, title, filename, mime, size_bytes, sha256, uploaded_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
      [company, collection, cleanTitle(title, name), name, mime ? String(mime).slice(0, 120) : null, buf.length, sha256, _uuid(uploadedBy)]
    );
    await client.query('INSERT INTO kb_files (document_id, bytes) VALUES ($1, $2)', [rows[0].id, buf]);
    await client.query('COMMIT');
    await audit({ companyId: company, sub: null, action: 'library.add', summary: `Library: "${rows[0].title}" added`, meta: { documentId: rows[0].id, bytes: buf.length } });
    return { document: publicDocument(rows[0]), duplicate: false, requeued: false };
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch { }
    throw e;
  } finally {
    client.release();
  }
}

async function listDocuments(companyId, { db = pool } = {}) {
  const company = _uuid(companyId);
  if (!company) throw httpError(404, 'not_found', 'No such company.');
  const { rows } = await db.query(
    `SELECT id, title, filename, size_bytes, status, error, pages, chunk_count, created_at, indexed_at
       FROM kb_documents WHERE company_id = $1 ORDER BY created_at DESC`,
    [company]
  );
  return rows.map(publicDocument);
}

async function removeDocument(companyId, documentId, { db = pool, audit = require('../companyAudit').record } = {}) {
  const company = _uuid(companyId);
  const id = _uuid(documentId);
  if (!company || !id) return null;
  const { rows } = await db.query('DELETE FROM kb_documents WHERE company_id = $1 AND id = $2 RETURNING id, title', [company, id]);
  if (!rows.length) return null;
  await audit({ companyId: company, sub: null, action: 'library.remove', summary: `Library: "${rows[0].title}" removed`, meta: { documentId: id } });
  logger.info('library', `document ${id} removed from company ${company}`);
  return { id, title: rows[0].title };
}

async function retryFailed(companyId, { db = pool } = {}) {
  const company = _uuid(companyId);
  if (!company) throw httpError(404, 'not_found', 'No such company.');
  const { rows } = await db.query(
    `UPDATE kb_documents SET status = 'queued', attempts = 0, error = NULL, locked_at = NULL, updated_at = NOW()
      WHERE company_id = $1 AND status = ANY($2::text[]) RETURNING id`,
    [company, RETRY]
  );
  return rows.map((r) => r.id);
}

async function totalBytes(companyId, { db = pool } = {}) {
  const company = _uuid(companyId);
  if (!company) return 0;
  const { rows } = await db.query('SELECT COALESCE(SUM(size_bytes), 0)::bigint AS n FROM kb_documents WHERE company_id = $1', [company]);
  return Number(rows[0].n);
}

async function readyIndex(companyId, { db = pool, titles = librarySettings().indexTitles } = {}) {
  const company = _uuid(companyId);
  if (!company) return { count: 0, titles: [] };
  const { rows } = await db.query(
    `SELECT title, count(*) OVER ()::int AS n FROM kb_documents
      WHERE company_id = $1 AND indexed_at IS NOT NULL AND chunk_count > 0
      ORDER BY indexed_at DESC LIMIT $2`,
    [company, titles]
  );
  return { count: rows.length ? rows[0].n : 0, titles: rows.map((r) => r.title) };
}

module.exports = {
  addDocument, listDocuments, removeDocument, retryFailed, totalBytes, readyIndex, collectionFor, publicDocument, cleanName, cleanTitle,
  DEFAULT_COLLECTION, READABLE, RETRY, STATUS_TEXT, httpError,
};
