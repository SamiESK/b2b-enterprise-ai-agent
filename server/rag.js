'use strict';


const { getBatchEmbeddings } = require('./aiServices');
const { embeddingSettings } = require('./embeddings');
const logger = require('./logger');


const CHUNK_SIZE    = 600;
const CHUNK_OVERLAP = 80;
const RAG_THRESHOLD = 2500;
const TOP_K         = 6;
const MAX_CHUNKS    = 460;
const EMBED_BATCH   = 100;


function chunkText(text, size = CHUNK_SIZE, overlap = CHUNK_OVERLAP) {
  const chunks = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + size, text.length);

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
    if (end >= text.length) break;
    start = end - overlap;

    if (chunks.length >= MAX_CHUNKS) break;
  }
  return chunks;
}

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

function _tooSlowToSearch(chunkCount) {
  try {
    const s = embeddingSettings();
    return s.local && chunkCount + 1 > s.ragMaxTexts;
  } catch { return false; }
}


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


async function retrieveRelevantChunks(query, text, topK = TOP_K, userId = null) {
  if (!text || !query) return text || '';
  if (text.length < RAG_THRESHOLD) return text;

  const chunks = chunkText(text);
  if (chunks.length <= topK) return text;

  if (_tooSlowToSearch(chunks.length)) {
    logger.info('rag', `${chunks.length} chunks is more than this server embeds while a command waits (EMBEDDINGS_RAG_MAX_TEXTS): the whole text goes`);
    return text;
  }

  try {
    const [[queryVec], chunkVecs] = await Promise.all([
      getBatchEmbeddings([query], userId, { kind: 'query' }),
      _embedAll(chunks, userId),
    ]);

    const scored = chunkVecs.map((vec, i) => ({
      i,
      chunk: chunks[i],
      score: cosineSim(queryVec, vec),
    }));

    const top = scored
      .sort((a, b) => b.score - a.score)
      .slice(0, topK)
      .sort((a, b) => a.i - b.i);

    logger.info('rag', `Retrieved ${top.length}/${chunks.length} chunks (scores: ${top.map(t => t.score.toFixed(2)).join(', ')})`);

    return top.map(t => t.chunk).join('\n\n[...]\n\n');
  } catch (err) {
    logger.warn('rag', `Retrieval failed — using full text fallback: ${err.message}`);
    return text;
  }
}

async function retrieveMeetingChunks(query, transcript, topK = TOP_K) {
  return retrieveRelevantChunks(query, transcript, topK);
}

module.exports = { retrieveRelevantChunks, retrieveMeetingChunks, chunkText, MAX_CHUNKS, EMBED_BATCH };
