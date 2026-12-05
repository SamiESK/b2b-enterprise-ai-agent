'use strict';

const _posInt = (raw, fallback) => {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
};

function librarySettings(env = process.env) {
  return {
    maxFileBytes: _posInt(env.LIBRARY_MAX_FILE_MB, 50) * 1024 * 1024,
    maxChars: _posInt(env.LIBRARY_MAX_CHARS, 3_000_000),
    maxPages: _posInt(env.LIBRARY_MAX_PAGES, 2000),
    maxChunks: _posInt(env.LIBRARY_MAX_CHUNKS, 5000),
    maxTotalBytes: _posInt(env.LIBRARY_MAX_TOTAL_GB, 20) * 1024 * 1024 * 1024,
    maxTotalChunks: _posInt(env.LIBRARY_MAX_TOTAL_PASSAGES, 1_000_000),
    extractMemoryMb: _posInt(env.LIBRARY_EXTRACT_MEMORY_MB, 1024),
    extractTimeoutMs: _posInt(env.LIBRARY_EXTRACT_TIMEOUT_MS, 300_000),
    embedBatch: _posInt(env.LIBRARY_EMBED_BATCH, 8),
    embedPauseMs: _posInt(env.LIBRARY_EMBED_PAUSE_MS, 200),
    attempts: _posInt(env.LIBRARY_INDEX_ATTEMPTS, 3),
    passages: _posInt(env.LIBRARY_PASSAGES, 8),
    passagesPerDocument: _posInt(env.LIBRARY_PASSAGES_PER_DOCUMENT, 3),
    passageChars: _posInt(env.LIBRARY_PASSAGE_CHARS, 14_000),
    readChars: _posInt(env.LIBRARY_READ_CHARS, 12_000),
    searchTimeoutMs: _posInt(env.LIBRARY_SEARCH_TIMEOUT_MS, 3000),
    previewChars: _posInt(env.LIBRARY_PREVIEW_CHARS, 300),
    maxDistance: Number(env.LIBRARY_MAX_DISTANCE) > 0 ? Number(env.LIBRARY_MAX_DISTANCE) : 0.7,
    indexTitles: _posInt(env.LIBRARY_INDEX_TITLES, 20),
  };
}

module.exports = { librarySettings };
