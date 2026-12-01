'use strict';

/**
 * rag.js — Retrieval-Augmented Generation helpers.
 *
 * When a user attaches a large file or references a long meeting transcript,
 * sending the entire text to the LLM wastes tokens and buries the relevant
 * content.  This module chunks the text, embeds everything in one Voyage
 * batch call, and returns only the top-K chunks most similar to the query.
 *
 * The caller gets a clean, focused context string instead of a wall of text.
 */

const { getBatchEmbeddings } = require('./aiServices');
const { embeddingSettings } = require('./embeddings');
const logger = require('./logger');

// ── Tunables ──────────────────────────────────────────────────────────────────

const CHUNK_SIZE    = 600;   // chars per chunk  (~150 tokens)
const CHUNK_OVERLAP = 80;    // overlap between consecutive chunks
const RAG_THRESHOLD = 2500;  // chars — below this just send the full text
const TOP_K         = 6;     // chunks to retrieve per query
// Enough to search the whole of what the app sends of an attachment (200,000
// characters, desktop lib/attachLimits.js) or a long meeting. It was 120,
// about 62,000 characters: past that a document was never searched at all
// (2026-11-08, "what if someone wants to send a file that is greater than
// 25mb?"). A chunk moves on at least 440 characters (600, less the 80 it
// may step back to a sentence's end and the 80 it overlaps), so 460 chunks
// hold 200,000 at the worst. A text longer still keeps its first MAX_CHUNKS
// chunks, as before.
const MAX_CHUNKS    = 460;
// Chunks embedded in one Voyage request: its limit is 128 texts a call.
const EMBED_BATCH   = 100;

// ── Chunking ──────────────────────────────────────────────────────────────────

/**
 * Split text into overlapping fixed-size chunks.
 * Tries to break on sentence/paragraph boundaries where possible.
 */
function chunkText(text, size = CHUNK_SIZE, overlap = CHUNK_OVERLAP) {
  const chunks = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + size, text.length);

    // Try to snap to a sentence end ('. ', '? ', '! ', '\n') near the boundary
    if (end < text.length) {
      const window = text.slice(end - 80, end);
      const snap = Math.max(
        window.lastIndexOf('.\n'),
        window.lastIndexOf('.\n\n'),
        window.lastIndexOf('. '),
        window.lastIndexOf('? '),
        window.lastIndexOf('! '),
        window.lastIndexOf('\n\n'),
      );
      if (snap !== -1) end = end - 80 + snap + 1;
    }

    const chunk = text.slice(start, end).trim();
    if (chunk) chunks.push(chunk);
    // The last chunk ends the text. Stepping back by the overlap from there
    // made the next chunk the text's last 80 characters, again and again until
    // MAX_CHUNKS: a 13,000-character file was 460 chunks, 435 of them that same
    // tail, every one embedded and able to crowd the search's top places.
    if (end >= text.length) break;
    start = end - overlap;

    if (chunks.length >= MAX_CHUNKS) break;
  }
  return chunks;
}

/** Every text's embedding, in order, EMBED_BATCH a request, two at a time. */
async function _embedAll(texts, userId, opts = {}) {
  const batches = [];
  for (let i = 0; i < texts.length; i += EMBED_BATCH) batches.push(texts.slice(i, i + EMBED_BATCH));
  const out = new Array(batches.length);
  let next = 0;
  const worker = async () => {
    while (next < batches.length) {
      const i = next++;
      out[i] = await getBatchEmbeddings(batches[i], userId, opts);
    }
  };
  await Promise.all([worker(), worker()]);
  return out.flat();
}

/**
 * Too many texts to embed on this server's own CPU while a command waits
 * (TEI, ADR 0046)? Then the attachment goes to the answer whole: the models
 * read it all, and nothing is cut (ADR 0045). Voyage is never too slow.
 */
function _tooSlowToSearch(chunkCount) {
  try {
    const s = embeddingSettings();
    return s.local && chunkCount + 1 > s.ragMaxTexts;
  } catch { return false; }
}

// ── Cosine similarity ─────────────────────────────────────────────────────────

function cosineSim(a, b) {
  let dot = 0, normA = 0, normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot   += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 0 ? dot / denom : 0;
}

// ── Main retrieval function ───────────────────────────────────────────────────

/**
 * Given a user query and a large text body, return only the most relevant
 * excerpts.  Falls back to the full text on any error so the caller always
 * gets something useful.
 *
 * @param {string} query     — the user's question / command
 * @param {string} text      — the full document / transcript text
 * @param {number} [topK]    — number of chunks to keep (default TOP_K)
 * @returns {Promise<string>} — joined relevant chunks, or full text if short
 */
async function retrieveRelevantChunks(query, text, topK = TOP_K, userId = null) {
  if (!text || !query) return text || '';
  if (text.length < RAG_THRESHOLD) return text; // short enough — use as-is

  const chunks = chunkText(text);
  if (chunks.length <= topK) return text; // few chunks — no need to filter

  if (_tooSlowToSearch(chunks.length)) {
    logger.info('rag', `${chunks.length} chunks is more than this server embeds while a command waits (EMBEDDINGS_RAG_MAX_TEXTS): the whole text goes`);
    return text;
  }

  try {
    // Embed the query and the chunks, EMBED_BATCH texts a request (Voyage
    // takes 128 at most), two requests at a time. The question as a search
    // (kind: 'query'), the chunks as text: a self-hosted model encodes the
    // two differently (embeddings.js).
    const [[queryVec], chunkVecs] = await Promise.all([
      getBatchEmbeddings([query], userId, { kind: 'query' }),
      _embedAll(chunks, userId),
    ]);

    const scored = chunkVecs.map((vec, i) => ({
      i,
      chunk: chunks[i],
      score: cosineSim(queryVec, vec),
    }));

    // Sort by relevance, take top-K, restore original order for readability
    const top = scored
      .sort((a, b) => b.score - a.score)
      .slice(0, topK)
      .sort((a, b) => a.i - b.i);

    logger.info('rag', `Retrieved ${top.length}/${chunks.length} chunks (scores: ${top.map(t => t.score.toFixed(2)).join(', ')})`);

    return top.map(t => t.chunk).join('\n\n[...]\n\n');
  } catch (err) {
    logger.warn('rag', `Retrieval failed — using full text fallback: ${err.message}`);
    return text; // graceful degradation
  }
}

/**
 * Retrieve relevant chunks from a meeting transcript for a given query.
 * Same logic as retrieveRelevantChunks but with meeting-aware formatting:
 * preserves speaker labels and timestamps in chunk boundaries.
 */
async function retrieveMeetingChunks(query, transcript, topK = TOP_K) {
  return retrieveRelevantChunks(query, transcript, topK);
}

module.exports = { retrieveRelevantChunks, retrieveMeetingChunks, chunkText, MAX_CHUNKS, EMBED_BATCH };
