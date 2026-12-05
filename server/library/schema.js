'use strict';

function statements(dims) {
  return [
    `CREATE TABLE IF NOT EXISTS kb_collections (
      id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      company_id  UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
      name        TEXT NOT NULL,
      sensitive   BOOLEAN NOT NULL DEFAULT false,
      created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (company_id, name)
    )`,
    `ALTER TABLE kb_collections ENABLE ROW LEVEL SECURITY`,
    `CREATE TABLE IF NOT EXISTS kb_documents (
      id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      company_id        UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
      collection_id     UUID NOT NULL REFERENCES kb_collections(id) ON DELETE CASCADE,
      title             TEXT NOT NULL,
      filename          TEXT NOT NULL,
      mime              TEXT,
      size_bytes        INTEGER NOT NULL,
      sha256            TEXT NOT NULL,
      version           INTEGER NOT NULL DEFAULT 1,
      source            TEXT NOT NULL DEFAULT 'upload' CHECK (source IN ('upload', 'sharepoint', 'onedrive', 'gdrive')),
      status            TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'extracting', 'embedding', 'ready', 'failed', 'empty', 'too_large')),
      error             TEXT,
      attempts          INTEGER NOT NULL DEFAULT 0,
      pages             INTEGER,
      chars             INTEGER,
      chunk_count       INTEGER,
      embed_model       TEXT,
      embed_dims        INTEGER,
      extractor_version INTEGER,
      uploaded_by       UUID REFERENCES users(id) ON DELETE SET NULL,
      locked_at         TIMESTAMPTZ,
      created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      indexed_at        TIMESTAMPTZ
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_kb_documents_hash ON kb_documents(collection_id, sha256)`,
    `CREATE INDEX IF NOT EXISTS idx_kb_documents_company ON kb_documents(company_id, created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_kb_documents_queue ON kb_documents(status, created_at) WHERE status IN ('queued', 'extracting', 'embedding')`,
    `ALTER TABLE kb_documents ENABLE ROW LEVEL SECURITY`,
    `CREATE TABLE IF NOT EXISTS kb_files (
      document_id UUID PRIMARY KEY REFERENCES kb_documents(id) ON DELETE CASCADE,
      bytes       BYTEA NOT NULL
    )`,
    `ALTER TABLE kb_files ENABLE ROW LEVEL SECURITY`,
    `CREATE TABLE IF NOT EXISTS kb_chunks (
      id            BIGSERIAL PRIMARY KEY,
      document_id   UUID NOT NULL REFERENCES kb_documents(id) ON DELETE CASCADE,
      collection_id UUID NOT NULL,
      company_id    UUID NOT NULL,
      version       INTEGER NOT NULL,
      ord           INTEGER NOT NULL,
      locator       JSONB NOT NULL DEFAULT '{}'::jsonb,
      content       TEXT NOT NULL,
      content_norm  TEXT NOT NULL,
      tsv           tsvector GENERATED ALWAYS AS (array_to_tsvector(array_remove(string_to_array(content_norm, ' '), ''))) STORED,
      embedding     vector(${dims})
    )`,
    `CREATE INDEX IF NOT EXISTS idx_kb_chunks_doc ON kb_chunks(document_id, version, ord)`,
    `CREATE INDEX IF NOT EXISTS idx_kb_chunks_company ON kb_chunks(company_id)`,
    `CREATE INDEX IF NOT EXISTS idx_kb_chunks_tsv ON kb_chunks USING gin (tsv)`,
    `CREATE INDEX IF NOT EXISTS idx_kb_chunks_embedding ON kb_chunks USING hnsw (embedding vector_cosine_ops)`,
    `ALTER TABLE kb_chunks ENABLE ROW LEVEL SECURITY`,
  ];
}

module.exports = { statements };
