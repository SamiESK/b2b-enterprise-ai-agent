const { Pool } = require('pg');
const { embeddingDims, alignVectorColumns } = require('./embeddings');

// How many numbers a memory vector has: the embedding model's (embeddings.js,
// ADR 0046). 1536 on QuickMind's own servers (Voyage); a company's own server
// running a model of its own gives its size here, so a NEW database is built
// to fit it. An existing database keeps its columns (CREATE ... IF NOT
// EXISTS); alignVectorColumns below resizes them only while they hold nothing.
const DIMS = embeddingDims();

// A NEW, EMPTY DATABASE IS BUILT BY RUNNING THESE IN ORDER (ADR 0046): a
// company's own server starts from nothing, where QuickMind's production
// database was restored from a copy. So a table comes after every table it
// references. user_memory used to lead the list, before users and
// conversations existed, and an empty database failed at it on boot
// (migrations-fresh-db.test.js builds one from nothing).
const STATEMENTS = [
  // pgvector extension — required for user_memory embeddings
  `CREATE EXTENSION IF NOT EXISTS vector`,

  `CREATE TABLE IF NOT EXISTS users (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    supabase_id TEXT UNIQUE NOT NULL,
    email       TEXT,
    name        TEXT,
    created_at  TIMESTAMPTZ DEFAULT NOW(),
    updated_at  TIMESTAMPTZ DEFAULT NOW()
  )`,
  // Add avatar_url column
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_url TEXT`,

  // Rename auth0_sub → supabase_id for existing deployments migrating from Auth0
  `DO $$ BEGIN
    IF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_name = 'users' AND column_name = 'auth0_sub'
    ) THEN
      ALTER TABLE users RENAME COLUMN auth0_sub TO supabase_id;
    END IF;
  END $$`,
  `CREATE TABLE IF NOT EXISTS conversations (
    id            TEXT PRIMARY KEY,
    user_id       UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title         TEXT,
    source        TEXT DEFAULT 'quickmind',
    source_text   TEXT,
    message_count INTEGER DEFAULT 0,
    last_result   TEXT,
    created_at    TIMESTAMPTZ DEFAULT NOW(),
    updated_at    TIMESTAMPTZ DEFAULT NOW()
  )`,

  // Global memory layer — stores per-user facts extracted from conversations.
  // After users and conversations, which it references (see the top).
  `CREATE TABLE IF NOT EXISTS user_memory (
    id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id                UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    content                TEXT NOT NULL,
    source_conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL,
    embedding              vector(${DIMS}),
    created_at             TIMESTAMPTZ DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_user_memory_user_id ON user_memory(user_id, created_at DESC)`,

  `CREATE TABLE IF NOT EXISTS messages (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    role            TEXT NOT NULL,
    content         TEXT NOT NULL,
    position        INTEGER NOT NULL DEFAULT 0,
    created_at      TIMESTAMPTZ DEFAULT NOW()
  )`,
  // What context rode along with a user message ("Sentry — TypeError…" tab,
  // selected app names) — renderers show it as a chip with a tooltip instead
  // of the raw context text ever appearing in the saved message. The icon is
  // the source app's small data-URL icon (a few KB) so replayed chips look
  // identical to live ones.
  `ALTER TABLE messages ADD COLUMN IF NOT EXISTS context_label TEXT`,
  `ALTER TABLE messages ADD COLUMN IF NOT EXISTS context_icon  TEXT`,
  // Photo grid shown with an assistant answer (visual queries) — stored as JSON
  // [{url, imageUrl, full, title}] on the assistant row so reopening the chat
  // re-renders the images. Kept OUT of `content` so it never re-enters LLM context.
  `ALTER TABLE messages ADD COLUMN IF NOT EXISTS images JSONB`,
  // Web-search citations for an assistant answer: [{ n, url, title, domain,
  // label, span }] as normalised by server/citations.js. Persisted so reopening
  // a conversation — or opening it on another device — re-renders the source
  // chips instead of leaving bare [N] markers with nothing behind them. Kept OUT
  // of `content` for the same reason `images` is: it must never re-enter LLM
  // context as if the model had written it.
  `ALTER TABLE messages ADD COLUMN IF NOT EXISTS sources JSONB`,
  `CREATE TABLE IF NOT EXISTS user_settings (
    user_id    UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    settings   JSONB NOT NULL DEFAULT '{}',
    updated_at TIMESTAMPTZ DEFAULT NOW()
  )`,
  `CREATE TABLE IF NOT EXISTS usage (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    date        DATE NOT NULL DEFAULT CURRENT_DATE,
    ai_requests INTEGER NOT NULL DEFAULT 0,
    UNIQUE(user_id, date)
  )`,

  // Cost-instrumentation columns — token/STT consumption + estimated USD cost
  // per user per day. Estimates (see server/usageMeter.js) for unit-economics
  // visibility. Idempotent: safe to run on existing usage tables.
  `ALTER TABLE usage ADD COLUMN IF NOT EXISTS input_tokens     BIGINT  NOT NULL DEFAULT 0`,
  `ALTER TABLE usage ADD COLUMN IF NOT EXISTS output_tokens    BIGINT  NOT NULL DEFAULT 0`,
  `ALTER TABLE usage ADD COLUMN IF NOT EXISTS embedding_tokens BIGINT  NOT NULL DEFAULT 0`,
  `ALTER TABLE usage ADD COLUMN IF NOT EXISTS stt_seconds      NUMERIC NOT NULL DEFAULT 0`,
  `ALTER TABLE usage ADD COLUMN IF NOT EXISTS est_cost_usd     NUMERIC NOT NULL DEFAULT 0`,
  `CREATE TABLE IF NOT EXISTS support_tickets (
    id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    issue_type TEXT NOT NULL,
    description TEXT NOT NULL,
    status     TEXT NOT NULL DEFAULT 'open',
    admin_note TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
  )`,
  `CREATE TABLE IF NOT EXISTS snippets (
    id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    trigger    TEXT NOT NULL,
    expansion  TEXT NOT NULL,
    created_at TIMESTAMPTZ DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_snippets_user_id ON snippets(user_id, created_at DESC)`,

  // Dictionary — custom words for transcription accuracy
  `CREATE TABLE IF NOT EXISTS dictionary (
    id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    word       TEXT NOT NULL,
    created_at TIMESTAMPTZ DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_dictionary_user_id ON dictionary(user_id, created_at DESC)`,
  // How the word comes out WRONG ("pria" → "Priya"). The desktop rewrites it
  // after transcription; before this column the rule lived only in one
  // computer's local store and the Dictionary page's "sounds like" field saved
  // the misspelling as a second word instead. See server/dictionaryStore.js.
  `ALTER TABLE dictionary ADD COLUMN IF NOT EXISTS sounds_like TEXT`,

  // User rules — plain-language standing instructions the user authors in the
  // "Styles & Rules" tab. Distinct from extracted memory: these are explicit and
  // always injected. Currently mirrored in user_settings.writingRules (JSONB);
  // this table is their first-class home.
  //   scope: 'response' (how the AI replies) | 'writing' (text it writes/cleans)
  //          | 'both' (default — applies everywhere)
  //   client_id: the desktop's local rule id, so syncs upsert instead of dupe.
  `CREATE TABLE IF NOT EXISTS user_rules (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id       UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    client_id     TEXT,
    name          TEXT NOT NULL,
    instructions  TEXT NOT NULL,
    scope         TEXT NOT NULL DEFAULT 'both',
    enabled       BOOLEAN NOT NULL DEFAULT TRUE,
    sort_order    INTEGER NOT NULL DEFAULT 0,
    created_at    TIMESTAMPTZ DEFAULT NOW(),
    updated_at    TIMESTAMPTZ DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_user_rules_user_id ON user_rules(user_id, sort_order ASC, created_at ASC)`,
  // One row per (user, client rule) so the desktop can upsert on re-sync.
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_user_rules_user_client ON user_rules(user_id, client_id) WHERE client_id IS NOT NULL`,

  // Raw text chunks — stores verbatim source text for lossless retrieval
  `CREATE TABLE IF NOT EXISTS memory_chunks (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    source_type TEXT NOT NULL,
    source_ref  TEXT,
    content     TEXT NOT NULL,
    embedding   vector(${DIMS}),
    created_at  TIMESTAMPTZ DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_memory_chunks_user_id ON memory_chunks(user_id, created_at DESC)`,

  // Add content_hash column for deduplication — safe to run on existing tables
  `DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                   WHERE table_name='memory_chunks' AND column_name='content_hash') THEN
      ALTER TABLE memory_chunks ADD COLUMN content_hash TEXT;
    END IF;
  END $$`,

  // Partial unique index — prevents re-inserting the same chunk for the same source
  // Only applies when source_ref is set (imported/conversation chunks); null source_refs are exempt
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_chunks_dedup
   ON memory_chunks(user_id, source_ref, content_hash)
   WHERE source_ref IS NOT NULL AND content_hash IS NOT NULL`,

  // ── pgvector HNSW indexes — fast approximate nearest-neighbour search ─────────
  // Without these, every memory retrieval does a full sequential scan.
  // HNSW is memory-heavy at build time but O(log n) at query time.
  // Add memory_type column — categorizes memories as 'fact', 'narrative', or 'preference'
  `DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                   WHERE table_name='user_memory' AND column_name='memory_type') THEN
      ALTER TABLE user_memory ADD COLUMN memory_type TEXT NOT NULL DEFAULT 'fact';
    END IF;
  END $$`,

  `CREATE INDEX IF NOT EXISTS idx_user_memory_type ON user_memory(user_id, memory_type, created_at DESC)`,

  // Backfill any rows that pre-date the memory_type column — safe no-op if none exist
  `UPDATE user_memory SET memory_type = 'fact' WHERE memory_type IS NULL`,

  // Soft-supersession — when a fact is reconciled away, the stale claim can live
  // on verbatim in the raw chunk that produced it and in narrative summaries.
  // Marking those (non-destructively, so other content they carry isn't lost)
  // lets retrieval skip them. NULL = live; a timestamp = hidden from retrieval.
  `ALTER TABLE memory_chunks ADD COLUMN IF NOT EXISTS superseded_at TIMESTAMPTZ`,
  `ALTER TABLE user_memory   ADD COLUMN IF NOT EXISTS superseded_at TIMESTAMPTZ`,
  // The rows still waiting for an embedding (embeddingBackfill.js, hourly): a
  // partial index, so finding them never scans the table. Nearly always empty.
  `CREATE INDEX IF NOT EXISTS idx_user_memory_no_embedding   ON user_memory   (id) WHERE embedding IS NULL AND superseded_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS idx_memory_chunks_no_embedding ON memory_chunks (id) WHERE embedding IS NULL AND superseded_at IS NULL`,

  `CREATE INDEX IF NOT EXISTS idx_user_memory_embedding   ON user_memory    USING hnsw (embedding vector_cosine_ops)`,
  `CREATE INDEX IF NOT EXISTS idx_memory_chunks_embedding ON memory_chunks  USING hnsw (embedding vector_cosine_ops)`,

  `CREATE INDEX IF NOT EXISTS idx_conversations_user_id      ON conversations(user_id)`,
  `CREATE INDEX IF NOT EXISTS idx_messages_conversation_id   ON messages(conversation_id)`,
  `CREATE INDEX IF NOT EXISTS idx_conversations_user_created ON conversations(user_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_messages_conv_position     ON messages(conversation_id, position ASC)`,
  `CREATE INDEX IF NOT EXISTS idx_usage_user_date            ON usage(user_id, date)`,
  `CREATE INDEX IF NOT EXISTS idx_tickets_user_id            ON support_tickets(user_id, created_at DESC)`,

  // ── Row Level Security ──────────────────────────────────────────────────────
  // Enable RLS on all user-scoped tables. The service-role DB connection used by
  // the app bypasses RLS, so application-level user_id filtering is the primary
  // defence. These policies act as a second layer if a less-privileged connection
  // is ever used (e.g. anon key, read replicas, direct Supabase queries).
  //
  // Policy predicate: current_setting('app.current_user_id', true)::uuid
  // The app can optionally set this per-transaction via:
  //   SET LOCAL app.current_user_id = '<uuid>';

  `ALTER TABLE users              ENABLE ROW LEVEL SECURITY`,
  `ALTER TABLE conversations      ENABLE ROW LEVEL SECURITY`,
  `ALTER TABLE messages           ENABLE ROW LEVEL SECURITY`,
  `ALTER TABLE user_memory        ENABLE ROW LEVEL SECURITY`,
  `ALTER TABLE user_settings      ENABLE ROW LEVEL SECURITY`,
  `ALTER TABLE usage              ENABLE ROW LEVEL SECURITY`,
  `ALTER TABLE support_tickets    ENABLE ROW LEVEL SECURITY`,
  `ALTER TABLE snippets           ENABLE ROW LEVEL SECURITY`,

  // users — can only read/update own row
  `DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='users' AND policyname='users_own_row') THEN
      CREATE POLICY users_own_row ON users
        USING (id = current_setting('app.current_user_id', true)::uuid);
    END IF;
  END $$`,

  // conversations — scoped to owner
  `DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='conversations' AND policyname='conversations_owner') THEN
      CREATE POLICY conversations_owner ON conversations
        USING (user_id = current_setting('app.current_user_id', true)::uuid);
    END IF;
  END $$`,

  // messages — accessible only through conversations the user owns
  `DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='messages' AND policyname='messages_owner') THEN
      CREATE POLICY messages_owner ON messages
        USING (
          conversation_id IN (
            SELECT id FROM conversations
            WHERE user_id = current_setting('app.current_user_id', true)::uuid
          )
        );
    END IF;
  END $$`,

  // user_memory — scoped to owner
  `DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='user_memory' AND policyname='user_memory_owner') THEN
      CREATE POLICY user_memory_owner ON user_memory
        USING (user_id = current_setting('app.current_user_id', true)::uuid);
    END IF;
  END $$`,

  // user_settings — scoped to owner
  `DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='user_settings' AND policyname='user_settings_owner') THEN
      CREATE POLICY user_settings_owner ON user_settings
        USING (user_id = current_setting('app.current_user_id', true)::uuid);
    END IF;
  END $$`,

  // usage — scoped to owner
  `DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='usage' AND policyname='usage_owner') THEN
      CREATE POLICY usage_owner ON usage
        USING (user_id = current_setting('app.current_user_id', true)::uuid);
    END IF;
  END $$`,

  // support_tickets — scoped to owner
  `DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='support_tickets' AND policyname='tickets_owner') THEN
      CREATE POLICY tickets_owner ON support_tickets
        USING (user_id = current_setting('app.current_user_id', true)::uuid);
    END IF;
  END $$`,

  // snippets — scoped to owner
  `DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='snippets' AND policyname='snippets_owner') THEN
      CREATE POLICY snippets_owner ON snippets
        USING (user_id = current_setting('app.current_user_id', true)::uuid);
    END IF;
  END $$`,

  // memory_chunks — enable RLS (was missing from initial schema)
  `ALTER TABLE memory_chunks ENABLE ROW LEVEL SECURITY`,

  `DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='memory_chunks' AND policyname='memory_chunks_owner') THEN
      CREATE POLICY memory_chunks_owner ON memory_chunks
        USING (user_id = current_setting('app.current_user_id', true)::uuid);
    END IF;
  END $$`,

  // ── OAuth Integrations ──────────────────────────────────────────────────────
  `CREATE TABLE IF NOT EXISTS user_integrations (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id      UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    provider     TEXT NOT NULL,
    access_token TEXT,
    refresh_token TEXT,
    expires_at   TIMESTAMPTZ,
    scope        TEXT,
    metadata     JSONB DEFAULT '{}',
    connected_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at   TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE(user_id, provider)
  )`,

  `CREATE INDEX IF NOT EXISTS idx_user_integrations_user_id ON user_integrations(user_id)`,
  `ALTER TABLE user_integrations ENABLE ROW LEVEL SECURITY`,

  `DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='user_integrations' AND policyname='integrations_owner') THEN
      CREATE POLICY integrations_owner ON user_integrations
        USING (user_id = current_setting('app.current_user_id', true)::uuid);
    END IF;
  END $$`,

  // ── MCP servers (ADR 0011) ───────────────────────────────────────────────────
  // Unlike user_integrations (UNIQUE(user_id, provider), one fixed OAuth app per
  // provider key), an MCP server is an arbitrary user-supplied URL — a user may
  // add several, and each one carries its OWN discovered OAuth endpoints and
  // dynamically-registered client credentials (RFC 7591) rather than reading a
  // fixed entry out of integrations/config.js's PROVIDERS map.
  `CREATE TABLE IF NOT EXISTS user_mcp_servers (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id                 UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name                    TEXT NOT NULL,
    server_url              TEXT NOT NULL,
    status                  TEXT NOT NULL DEFAULT 'pending',
    authorization_endpoint  TEXT,
    token_endpoint          TEXT,
    registration_endpoint   TEXT,
    oauth_client_id         TEXT,
    oauth_client_secret     TEXT,
    access_token            TEXT,
    refresh_token           TEXT,
    expires_at              TIMESTAMPTZ,
    scope                   TEXT,
    tools_cache             JSONB DEFAULT '[]',
    tools_cached_at         TIMESTAMPTZ,
    last_error              TEXT,
    created_at              TIMESTAMPTZ DEFAULT NOW(),
    updated_at              TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE(user_id, server_url)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_user_mcp_servers_user_id ON user_mcp_servers(user_id)`,
  `ALTER TABLE user_mcp_servers ENABLE ROW LEVEL SECURITY`,

  `DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='user_mcp_servers' AND policyname='mcp_servers_owner') THEN
      CREATE POLICY mcp_servers_owner ON user_mcp_servers
        USING (user_id = current_setting('app.current_user_id', true)::uuid);
    END IF;
  END $$`,

  // ── Notes ─────────────────────────────────────────────────────────────────
  `CREATE TABLE IF NOT EXISTS notes (
    id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title      TEXT NOT NULL DEFAULT '',
    body       TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_notes_user_id ON notes(user_id, updated_at DESC)`,
  `ALTER TABLE notes ENABLE ROW LEVEL SECURITY`,
  `DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='notes' AND policyname='notes_owner') THEN
      CREATE POLICY notes_owner ON notes
        USING (user_id = current_setting('app.current_user_id', true)::uuid);
    END IF;
  END $$`,

  // ── QuickDot Prompts ──────────────────────────────────────────────────────
  `CREATE TABLE IF NOT EXISTS quickdot_prompts (
    id          TEXT NOT NULL,
    user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name        TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    prompt      TEXT NOT NULL DEFAULT '',
    shortcut    TEXT,
    is_builtin  BOOLEAN NOT NULL DEFAULT FALSE,
    settings    JSONB NOT NULL DEFAULT '{}',
    position    INTEGER NOT NULL DEFAULT 0,
    created_at  TIMESTAMPTZ DEFAULT NOW(),
    updated_at  TIMESTAMPTZ DEFAULT NOW(),
    PRIMARY KEY (user_id, id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_quickdot_user_pos ON quickdot_prompts(user_id, position ASC)`,
  `ALTER TABLE quickdot_prompts ENABLE ROW LEVEL SECURITY`,
  `DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='quickdot_prompts' AND policyname='quickdot_owner') THEN
      CREATE POLICY quickdot_owner ON quickdot_prompts
        USING (user_id = current_setting('app.current_user_id', true)::uuid);
    END IF;
  END $$`,

  // ── Dictation training data ───────────────────────────────────────────────
  // Logs every (raw transcript → cleaned output) pair for future fine-tuning.
  // Each row captures the full context that influenced cleanup so the fine-tuned
  // model can learn to produce the same output given the same inputs.
  `CREATE TABLE IF NOT EXISTS dictation_pairs (
    id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id        UUID REFERENCES users(id) ON DELETE SET NULL,
    raw_text       TEXT NOT NULL,
    cleaned_text   TEXT NOT NULL,
    app_context    TEXT,
    field_context  TEXT,
    confidence     REAL,
    word_count     INTEGER,
    skipped_llm    BOOLEAN DEFAULT FALSE,
    model_used     TEXT,
    created_at     TIMESTAMPTZ DEFAULT NOW()
  )`,

  `CREATE INDEX IF NOT EXISTS idx_dictation_pairs_created ON dictation_pairs(created_at DESC)`,

  // Add cleanup_path column — tracks which path fired (fast, llm_groq, llm_haiku, safety_reject, error)
  `DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                   WHERE table_name='dictation_pairs' AND column_name='cleanup_path') THEN
      ALTER TABLE dictation_pairs ADD COLUMN cleanup_path TEXT;
    END IF;
  END $$`,

  // ── Meeting Capture ─────────────────────────────────────────────────────────
  `CREATE TABLE IF NOT EXISTS meetings (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id           UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    started_at        TIMESTAMPTZ NOT NULL,
    ended_at          TIMESTAMPTZ NOT NULL,
    duration_seconds  INTEGER NOT NULL,
    app_context       TEXT,
    transcript_json   JSONB NOT NULL,
    summary           TEXT,
    key_decisions     JSONB,
    action_items      JSONB,
    topics_discussed  JSONB,
    notable_quotes    JSONB,
    speaker_names     JSONB,
    deepgram_minutes  NUMERIC,
    memories_kept     BOOLEAN DEFAULT FALSE,
    created_at        TIMESTAMPTZ DEFAULT NOW()
  )`,

  `CREATE INDEX IF NOT EXISTS idx_meetings_user_started ON meetings(user_id, started_at DESC)`,

  // Final state of the LIVE meeting notes (sections/decisions/action items) —
  // persisted at save time so the detailed notes survive the meeting instead of
  // being replaced by the short executive summary.
  `ALTER TABLE meetings ADD COLUMN IF NOT EXISTS live_notes JSONB`,

  `ALTER TABLE meetings ENABLE ROW LEVEL SECURITY`,

  `DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='meetings' AND policyname='meetings_owner') THEN
      CREATE POLICY meetings_owner ON meetings
        USING (user_id = current_setting('app.current_user_id', true)::uuid);
    END IF;
  END $$`,

  // Add source_meeting_id to user_memory and memory_chunks for cascade-delete
  `DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                   WHERE table_name='user_memory' AND column_name='source_meeting_id') THEN
      ALTER TABLE user_memory ADD COLUMN source_meeting_id UUID REFERENCES meetings(id) ON DELETE CASCADE;
    END IF;
  END $$`,

  `DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                   WHERE table_name='memory_chunks' AND column_name='source_meeting_id') THEN
      ALTER TABLE memory_chunks ADD COLUMN source_meeting_id UUID REFERENCES meetings(id) ON DELETE CASCADE;
    END IF;
  END $$`,

  // Backfill speaker_names for existing meetings that have transcript data but no speaker_names
  `UPDATE meetings m
   SET speaker_names = (
     SELECT jsonb_object_agg(speaker, 'Speaker ' || rn::text)
     FROM (
       SELECT DISTINCT seg->>'speaker' AS speaker,
              ROW_NUMBER() OVER (ORDER BY seg->>'speaker') AS rn
       FROM jsonb_array_elements(COALESCE(m.transcript_json, '[]'::jsonb)) AS seg
       WHERE (seg->>'speaker') IS NOT NULL
     ) speakers
   )
   WHERE m.speaker_names IS NULL
     AND jsonb_array_length(COALESCE(m.transcript_json, '[]'::jsonb)) > 0`,

  // Un-number the labels that were never anonymous. Both the backfill above and
  // the save route used to stamp "Speaker N" onto EVERY label in order of
  // appearance, so the user's own mic channel — labelled "Me" everywhere else in
  // the product — was saved as "Speaker 1" and read back as a stranger. Repairs
  // only placeholder values ("Speaker N") on non-anonymous keys: a real name the
  // user or an external mapping assigned never matches, and a genuinely anonymous
  // "Speaker N" key keeps its compacted number. Idempotent — the guard stops
  // matching once repaired. See server/meetingSpeakers.js.
  `UPDATE meetings m
   SET speaker_names = (
     SELECT jsonb_object_agg(
              e.key,
              CASE WHEN e.value ~ '^Speaker [0-9]+$' AND e.key !~ '^Speaker [0-9]+$'
                   THEN CASE WHEN e.key = 'others' THEN 'Others' ELSE e.key END
                   ELSE e.value END)
     FROM jsonb_each_text(m.speaker_names) AS e
   )
   WHERE m.speaker_names IS NOT NULL
     AND EXISTS (
       SELECT 1 FROM jsonb_each_text(m.speaker_names) AS e
       WHERE e.value ~ '^Speaker [0-9]+$' AND e.key !~ '^Speaker [0-9]+$'
     )`,

  // ── Reminders ──
  `CREATE TABLE IF NOT EXISTS reminders (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title           TEXT NOT NULL,
    body            TEXT,
    remind_at       TIMESTAMPTZ NOT NULL,
    conversation_id TEXT,
    fired           BOOLEAN DEFAULT FALSE,
    dismissed        BOOLEAN DEFAULT FALSE,
    created_at      TIMESTAMPTZ DEFAULT NOW()
  )`,

  `CREATE INDEX IF NOT EXISTS idx_reminders_user_due ON reminders(user_id, remind_at) WHERE fired = false AND dismissed = false`,
  // Seen in the bell, apart from archived (dismissed): routes/reminders.js.
  `ALTER TABLE reminders ADD COLUMN IF NOT EXISTS read_at TIMESTAMPTZ`,

  // ── Per-request cost attribution ────────────────────────────────────────────
  // One row per metered LLM/STT request (vs the `usage` table's per-user/day
  // rollup), so cost can be broken down by feature (endpoint) and model — e.g.
  // "command vs chat vs dictation-cleanup". No text content, only metadata; kept
  // (user_id → SET NULL) after account deletion so aggregate economics survive.
  `CREATE TABLE IF NOT EXISTS usage_events (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id       UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    kind          TEXT NOT NULL,
    endpoint      TEXT,
    model         TEXT,
    input_tokens  BIGINT  NOT NULL DEFAULT 0,
    output_tokens BIGINT  NOT NULL DEFAULT 0,
    stt_seconds   NUMERIC NOT NULL DEFAULT 0,
    images        INTEGER NOT NULL DEFAULT 0,
    est_cost_usd  NUMERIC NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS idx_usage_events_created ON usage_events(created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_usage_events_endpoint ON usage_events(endpoint, created_at DESC)`,

  // ── Plan + credit/transaction tracking (MEASUREMENT ONLY — nothing enforced) ──
  // A user's plan (stubbed; defaults free until billing exists). Credits and the
  // per-transaction rollup let you open any user and see each action's credit
  // burn + which model each sub-call used, so tier limits come from real data.
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS plan TEXT NOT NULL DEFAULT 'free'`,
  `ALTER TABLE usage_events ADD COLUMN IF NOT EXISTS transaction_id UUID`,
  `ALTER TABLE usage_events ADD COLUMN IF NOT EXISTS credits    NUMERIC NOT NULL DEFAULT 0`,
  `ALTER TABLE usage_events ADD COLUMN IF NOT EXISTS is_premium BOOLEAN NOT NULL DEFAULT false`,
  // One row per user-facing ACTION (command / dictation / meeting / quickdot),
  // rolling up its fan-out of sub-calls. Drill from here into usage_events via
  // transaction_id to see the individual calls (models + credits).
  `CREATE TABLE IF NOT EXISTS usage_transactions (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id         UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    kind            TEXT,
    endpoint        TEXT,
    primary_model   TEXT,
    models          TEXT,
    calls           INTEGER NOT NULL DEFAULT 0,
    total_cost_usd  NUMERIC NOT NULL DEFAULT 0,
    total_credits   NUMERIC NOT NULL DEFAULT 0,
    premium_credits NUMERIC NOT NULL DEFAULT 0,
    duration_ms     INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS idx_usage_txn_user   ON usage_transactions(user_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_usage_events_txn ON usage_events(transaction_id)`,

  // ── Plan rollout: everyone → Pro (measurement phase) ────────────────────────
  // We want REAL usage from every account flowing unlimited (Free gates would
  // otherwise interrupt real users), so during this phase all users are Pro and
  // only hand-picked test accounts are Free/Max. Two parts:
  //   1. A ONE-TIME backfill of existing 'free' users to 'pro', guarded by a
  //      marker table so it runs exactly once — re-running every boot would keep
  //      clobbering a deliberately-Free test account back to Pro.
  //   2. New signups default to 'pro'.
  // Individual test accounts are pinned separately via the PLAN_OVERRIDES env
  // (applied every boot in runMigrations below) or the admin /user/plan endpoint.
  `CREATE TABLE IF NOT EXISTS _plan_backfill_v1 (done BOOLEAN)`,
  `DO $$ BEGIN
     IF NOT EXISTS (SELECT 1 FROM _plan_backfill_v1) THEN
       UPDATE users SET plan = 'pro' WHERE plan = 'free';
       INSERT INTO _plan_backfill_v1 VALUES (true);
     END IF;
   END $$`,
  `ALTER TABLE users ALTER COLUMN plan SET DEFAULT 'pro'`,

  // ── Plan rollout: measurement phase ENDED — new signups are Free again ──────
  // Stripe went live (real Price IDs, live secret key, webhook verified) and
  // credit top-ups shipped, so the reason every account was defaulted to Pro —
  // getting real usage data flowing before billing existed — no longer applies.
  // This does NOT touch existing rows: an account this phase already put on Pro
  // (the backfill above, or every signup since) STAYS Pro. That is a deliberate,
  // separate decision — who to grandfather and who to ask to subscribe — and
  // not one a migration should make silently. The rows this phase gave Pro to
  // for free (as opposed to a real subscriber) are the ones with no Stripe
  // subscription behind them:
  //   SELECT id, email FROM users WHERE plan = 'pro' AND stripe_subscription_id IS NULL;
  // Only NEW rows are affected from here — ALTER COLUMN SET DEFAULT changes
  // nothing for a row that already exists.
  `ALTER TABLE users ALTER COLUMN plan SET DEFAULT 'free'`,

  // ── Per-ACCOUNT onboarding (not per-machine) ────────────────────────────────
  // A new account must complete the onboarding tour ONCE; after that it skips
  // straight to the app on ANY machine. Tracked by a timestamp on the user row
  // (set the first time onboarding completes). One-time backfill marks every
  // EXISTING user as already-onboarded so veterans aren't forced back through it;
  // rows created AFTER this migration start NULL → they get the tour.
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS onboarded_at TIMESTAMPTZ`,

  // ── About you: the onboarding questions (server/aboutYou.js) ────────────────
  // What the person does, what they want QuickMind for, how they heard of it.
  // All optional. about_answered_at is set on answer OR skip, so it doubles as
  // "already asked"; about_skipped tells the two apart for the answer rate.
  // Stored for analysis in the admin dashboard (routes/admin.js GET /about).
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS about_role        TEXT`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS about_role_other  TEXT`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS about_use_cases   TEXT[]`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS about_heard_from  TEXT`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS about_heard_other TEXT`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS about_skipped     BOOLEAN`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS about_answered_at TIMESTAMPTZ`,

  // ── Stripe billing ──────────────────────────────────────────────────────────
  // Links a user to their Stripe customer/subscription. plan is still the single
  // source of truth the app enforces on; these mirror Stripe so the webhook can
  // keep plan in sync and the Customer Portal can be opened for the right customer.
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS stripe_customer_id     TEXT`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS stripe_subscription_id TEXT`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS subscription_status    TEXT`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS current_period_end     TIMESTAMPTZ`,
  `CREATE INDEX IF NOT EXISTS idx_users_stripe_customer ON users(stripe_customer_id)`,
  // When a cancelled subscription ends (the plan stays until then), NULL when
  // it renews. Mirrored by the webhook so Subscription can say "ends Nov 22".
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS subscription_cancel_at TIMESTAMPTZ`,
  // When the current run of declined renewals began (NULL unless past_due): the
  // paid plan stays for BILLING.pastDueGraceDays from here (billingState.js).
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS payment_failed_at TIMESTAMPTZ`,

  // ── Billing periods — replenish credits on the SUBSCRIBER'S renewal date ────
  // Premium credits and the monthly cost ceiling used to reset on the 1st of
  // the calendar month for everyone, regardless of when they actually
  // subscribed — so anyone who signed up after the 1st got a bonus second pool
  // days later, before Stripe had renewed or charged them at all. Stripe's
  // billing period is neither fixed-length nor calendar-aligned, so lining the
  // reset up with it needs an actual record of each period's boundaries — the
  // old "group raw usage by date_trunc('month', …)" trick only works because
  // calendar months ARE fixed, known boundaries; a personalized, Stripe-driven
  // period is not reconstructable from timestamps alone.
  //
  // One row per billing period Stripe reports for a user (stripeWebhook.js
  // applySubscription, on customer.subscription.created/updated — Stripe fires
  // .updated on every renewal, since the period dates are exactly what
  // changes). UNIQUE(user_id, period_start) makes a redelivered webhook for
  // the same period a no-op; a genuinely new period inserts a new row. `plan`
  // is the plan ACTIVE during that period, so a mid-period upgrade/downgrade
  // no longer has to approximate a past period's pool with the current plan.
  //
  // A user with no rows here (never subscribed, a PLAN_OVERRIDES test account,
  // or an existing subscriber who hasn't hit a renewal since this shipped)
  // falls back to the calendar-month behavior this replaces — see
  // planGate.js's currentPeriodStart. That fallback is temporary for a real
  // subscriber: their next renewal webhook gives them a proper row and they
  // never fall back again.
  `CREATE TABLE IF NOT EXISTS billing_periods (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id      UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    plan         TEXT NOT NULL,
    period_start TIMESTAMPTZ NOT NULL,
    period_end   TIMESTAMPTZ NOT NULL,
    created_at   TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE(user_id, period_start)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_billing_periods_user ON billing_periods(user_id, period_start DESC)`,
  // Credit top-ups — one row per PAID one-off Checkout (webhook-written). The
  // Stripe session id is UNIQUE so a redelivered webhook cannot credit twice.
  // credits/usd are copied from config TOPUP_PACKS at purchase time, so a later
  // repricing never rewrites what someone already bought. Balance is derived
  // (planGate.premiumAllowance): purchases minus each month's premium overflow
  // beyond the plan pool — no deduction rows to keep in sync.
  `CREATE TABLE IF NOT EXISTS credit_topups (
    id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id               UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    pack                  TEXT NOT NULL,
    credits               NUMERIC NOT NULL,
    usd                   NUMERIC NOT NULL,
    stripe_session_id     TEXT NOT NULL UNIQUE,
    stripe_payment_intent TEXT,
    created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_credit_topups_user ON credit_topups(user_id)`,
  `CREATE INDEX IF NOT EXISTS idx_usage_events_user_premium ON usage_events(user_id, created_at) WHERE is_premium = true`,
  `CREATE TABLE IF NOT EXISTS _onboarded_backfill_v1 (done BOOLEAN)`,
  `DO $$ BEGIN
     IF NOT EXISTS (SELECT 1 FROM _onboarded_backfill_v1) THEN
       UPDATE users SET onboarded_at = NOW() WHERE onboarded_at IS NULL;
       INSERT INTO _onboarded_backfill_v1 VALUES (true);
     END IF;
   END $$`,

  // ── Daily Brief ─────────────────────────────────────────────────────────────
  // One cached brief per user per LOCAL day it covers (the client supplies its
  // local date — the server never guesses timezones). Generated on demand the
  // first time the user's app asks for that day, then served from here.
  `CREATE TABLE IF NOT EXISTS daily_briefs (
    id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    brief_date DATE NOT NULL,
    brief      JSONB NOT NULL,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE(user_id, brief_date)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_daily_briefs_user_date ON daily_briefs(user_id, brief_date DESC)`,
  // Conversational continuity: things the user deferred mid-conversation
  // ("after X", "later") — captured by the extraction pass, injected as the
  // OPEN LOOPS block, resolved by the same pass when addressed. Deliberately
  // NOT user_memory rows: no embedding, no memory-UI presence, no semantic
  // retrieval; conversation-scoped and gone with the conversation.
  `CREATE TABLE IF NOT EXISTS open_loops (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    item            TEXT NOT NULL,
    condition       TEXT,
    status          TEXT NOT NULL DEFAULT 'open',
    created_at      TIMESTAMPTZ DEFAULT NOW(),
    resolved_at     TIMESTAMPTZ
  )`,
  `CREATE INDEX IF NOT EXISTS idx_open_loops_conv ON open_loops(user_id, conversation_id, status, created_at)`,
  // Two-step verification recovery codes (ADR 0010). GoTrue holds the TOTP
  // factor; it has no recovery codes, so they live here — as SHA-256 only. A
  // used code keeps its row (used_at) so "3 of 8 left" can be shown; minting a
  // new set deletes the old one outright.
  `CREATE TABLE IF NOT EXISTS mfa_recovery_codes (
    id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    code_hash  TEXT NOT NULL,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    used_at    TIMESTAMPTZ
  )`,
  `CREATE INDEX IF NOT EXISTS idx_mfa_recovery_codes_user ON mfa_recovery_codes(user_id)`,
  // ── One-time cleanup: the dual-written chat twins ─────────────────────────
  // Until 2026-09-09 the desktop uploaded each exchange under its own
  // `hist_…` id while the server had already saved it under a `qm_…` one
  // (routes/ai.js has the story). Same messages, two rows, two titles. The
  // client merge now hides such twins; this removes the shadow rows so they
  // stop coming back on every sync. Deliberately narrow — a `hist_` row goes
  // ONLY when the same user has a non-`hist_` row started within two minutes
  // of it, with the identical first user message, holding at least as many
  // messages. A `hist_` row with no such twin (an offline save the server
  // never saw) is the only copy and stays. Messages cascade. Idempotent: the
  // second run finds nothing.
  `DELETE FROM conversations h
    WHERE h.id LIKE 'hist\\_%'
      AND EXISTS (
        SELECT 1 FROM conversations q
         WHERE q.user_id = h.user_id
           AND q.id NOT LIKE 'hist\\_%'
           AND ABS(EXTRACT(EPOCH FROM (q.created_at - h.created_at))) <= 120
           AND COALESCE(q.message_count, 0) >= COALESCE(h.message_count, 0)
           AND (SELECT m.content FROM messages m WHERE m.conversation_id = q.id AND m.role = 'user' ORDER BY m.position LIMIT 1)
             = (SELECT m.content FROM messages m WHERE m.conversation_id = h.id AND m.role = 'user' ORDER BY m.position LIMIT 1)
      )`,

  // ── One-time cleanup: reword the built-in "Polish" preset ────────────────
  // The original instruction ("...clearer, more concise, and true to the
  // writer's voice") put no ceiling on "clearer" — models default to a more
  // formal, elevated register absent from the source text, which read as
  // stilted rather than polished. routes/quickdot.js's DEFAULT_PROMPTS only
  // seeds NEW users; everyone who already has the "polish" row needs it
  // rewritten in place. Scoped to an EXACT match of the old default text so a
  // user who customized their own "Polish" preset (still is_builtin = true —
  // editing a built-in preset does not clear that flag) is never overwritten.
  // Idempotent: after the first run no row still holds the old text.
  `UPDATE quickdot_prompts
      SET prompt = 'Lightly polish this text — fix awkward phrasing, tighten it up, and correct any errors. Keep the vocabulary, tone, and phrasing natural and casual, exactly how the writer would actually say it. Don''t make it sound more formal, sophisticated, or ''written by AI.'' Output only the rewritten text, no preamble.',
          updated_at = NOW()
    WHERE id = 'polish'
      AND is_builtin = true
      AND prompt = 'Polish this text to be clearer, more concise, and true to the writer''s voice. Output only the rewritten text, no preamble.'`,

  // ── One-time cleanup: drop stored Zoom OAuth tokens ──────────────────────
  // The Zoom provider is gone (ADR 0013). DELETE /api/integrations/:provider
  // rejects a provider that is not in PROVIDERS, so a user could never remove
  // these encrypted tokens themselves; and the Zoom Marketplace app has been
  // deleted by the owner, which invalidated every issued token, so there is
  // nothing to revoke — only rows to clean. Idempotent: nothing writes
  // provider = 'zoom' any more.
  `DELETE FROM user_integrations WHERE provider = 'zoom'`,

  // ── Hosted Claude connector (ADR 0015) ────────────────────────────────────
  // QuickMind as an OAuth 2.1 authorization server for Claude's custom
  // connectors: dynamically registered clients, one-time codes, and grants
  // whose tokens can only read through /mcp. Every secret is stored as a
  // SHA-256 hash — a database read yields nothing usable.
  `CREATE TABLE IF NOT EXISTS connector_clients (
    client_id     TEXT PRIMARY KEY,
    client_name   TEXT NOT NULL DEFAULT '',
    redirect_uris JSONB NOT NULL,
    created_at    TIMESTAMPTZ DEFAULT NOW(),
    last_used_at  TIMESTAMPTZ
  )`,
  `CREATE TABLE IF NOT EXISTS connector_grants (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id      UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    client_id    TEXT NOT NULL,
    client_name  TEXT NOT NULL DEFAULT '',
    categories   JSONB NOT NULL DEFAULT '[]',
    created_at   TIMESTAMPTZ DEFAULT NOW(),
    last_used_at TIMESTAMPTZ,
    revoked_at   TIMESTAMPTZ
  )`,
  `CREATE INDEX IF NOT EXISTS idx_connector_grants_user ON connector_grants(user_id)`,
  `ALTER TABLE connector_grants ENABLE ROW LEVEL SECURITY`,
  `DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='connector_grants' AND policyname='connector_grants_owner') THEN
      CREATE POLICY connector_grants_owner ON connector_grants
        USING (user_id = current_setting('app.current_user_id', true)::uuid);
    END IF;
  END $$`,
  `CREATE TABLE IF NOT EXISTS connector_codes (
    code_hash      TEXT PRIMARY KEY,
    client_id      TEXT NOT NULL,
    user_id        UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    redirect_uri   TEXT NOT NULL,
    code_challenge TEXT NOT NULL,
    categories     JSONB NOT NULL DEFAULT '[]',
    expires_at     TIMESTAMPTZ NOT NULL,
    used_at        TIMESTAMPTZ
  )`,
  `CREATE TABLE IF NOT EXISTS connector_tokens (
    token_hash TEXT PRIMARY KEY,
    grant_id   UUID NOT NULL REFERENCES connector_grants(id) ON DELETE CASCADE,
    kind       TEXT NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    used_at    TIMESTAMPTZ,
    created_at TIMESTAMPTZ DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_connector_tokens_grant ON connector_tokens(grant_id)`,
  // Short-lived sign-in state: the Google PKCE verifier and a signed-in-but-
  // not-yet-second-step session. Data is encrypted (integrations/crypto.js).
  `CREATE TABLE IF NOT EXISTS connector_pending (
    id         TEXT PRIMARY KEY,
    kind       TEXT NOT NULL,
    data       TEXT NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL
  )`,

  // ── What memory stops keeping (ADR 0021): a ONE-TIME clean-up ───────────────
  // The code no longer saves these; this removes the rows saved before it.
  // Guarded by a marker table so it runs once, not every boot.
  //   1. Screen text ('highlighted' chunks) — other people's words, never the
  //      user's own memory.
  //   2. The assistant's replies, saved verbatim as 'conversation' chunks. A
  //      chunk is found inside the assistant message of the same conversation
  //      it came from; one that also appears in a USER message is kept.
  //   3. Narratives: ONE per conversation now. The longest is kept (the newest
  //      summary in practice — summaries run 3–7 sentences, per-exchange
  //      narratives 2–5), newest on a tie.
  `CREATE TABLE IF NOT EXISTS _memory_trim_v1 (done BOOLEAN)`,
  `DO $$ BEGIN
     IF NOT EXISTS (SELECT 1 FROM _memory_trim_v1) THEN
       DELETE FROM memory_chunks WHERE source_type = 'highlighted';
       DELETE FROM memory_chunks c
        WHERE c.source_type = 'conversation'
          AND EXISTS (SELECT 1 FROM messages m
                       WHERE m.conversation_id = c.source_ref AND m.role = 'assistant'
                         AND position(c.content IN m.content) > 0)
          AND NOT EXISTS (SELECT 1 FROM messages m
                       WHERE m.conversation_id = c.source_ref AND m.role = 'user'
                         AND position(c.content IN m.content) > 0);
       DELETE FROM user_memory u
        WHERE u.memory_type = 'narrative' AND u.source_conversation_id IS NOT NULL
          AND EXISTS (SELECT 1 FROM user_memory n
                       WHERE n.user_id = u.user_id AND n.memory_type = 'narrative'
                         AND n.source_conversation_id = u.source_conversation_id
                         AND n.id <> u.id
                         AND (length(n.content) > length(u.content)
                              OR (length(n.content) = length(u.content)
                                  AND (n.created_at, n.id::text) > (u.created_at, u.id::text))));
       INSERT INTO _memory_trim_v1 VALUES (true);
     END IF;
   END $$`,

  // ── Keyword retrieval index (ADR 0021) ──────────────────────────────────────
  // retrieveRelevantMemories' keyword half filters on lower(content) LIKE
  // '%term%' OR …; a trigram GIN index on that expression answers it without
  // reading every row the user owns. pg_trgm ships with Postgres (contrib) and
  // is a trusted extension, so the database owner can create it on the single
  // host and on RDS alike. It is still guarded: an index is a speed-up, and a
  // database that refuses the extension must not stop the API from booting —
  // retrieval just keeps the sequential scan it has today.
  `DO $$ BEGIN
     CREATE EXTENSION IF NOT EXISTS pg_trgm;
   EXCEPTION WHEN OTHERS THEN
     RAISE NOTICE 'pg_trgm unavailable (%), keyword retrieval stays unindexed', SQLERRM;
   END $$`,
  // The opclass is schema-qualified from pg_extension: a database that came from
  // Supabase keeps its extensions in an `extensions` schema, which need not be
  // on the search path. Guarded for the same reason as the extension itself.
  `DO $$
   DECLARE s TEXT;
   BEGIN
     SELECT n.nspname INTO s FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
      WHERE e.extname = 'pg_trgm';
     IF s IS NOT NULL THEN
       EXECUTE format('CREATE INDEX IF NOT EXISTS idx_user_memory_content_trgm ON user_memory USING gin (lower(content) %I.gin_trgm_ops)', s);
       EXECUTE format('CREATE INDEX IF NOT EXISTS idx_memory_chunks_content_trgm ON memory_chunks USING gin (lower(content) %I.gin_trgm_ops)', s);
     END IF;
   EXCEPTION WHEN OTHERS THEN
     RAISE NOTICE 'trigram indexes not created (%), keyword retrieval stays unindexed', SQLERRM;
   END $$`,

  // ── A user's own AI provider keys (ADR 0022) ────────────────────────────────
  // One row per (user, provider). key_enc is AES-256-GCM (integrations/
  // crypto.js); only key_hint (the last four characters) is ever shown.
  // `active` picks the provider QuickMind uses for this user; the partial
  // unique index makes "at most one active" a database fact, so two racing
  // switches cannot both win. Not in user_settings: GET /api/settings returns
  // that whole blob to the app, and a key must never travel back once saved.
  `CREATE TABLE IF NOT EXISTS user_llm_keys (
    user_id          UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    provider         TEXT NOT NULL CHECK (provider IN ('openrouter', 'anthropic', 'openai')),
    key_enc          TEXT NOT NULL,
    key_hint         TEXT NOT NULL,
    status           TEXT NOT NULL DEFAULT 'ok' CHECK (status IN ('ok', 'invalid', 'no_credit')),
    active           BOOLEAN NOT NULL DEFAULT FALSE,
    training_ack_at  TIMESTAMPTZ,
    checked_at       TIMESTAMPTZ,
    created_at       TIMESTAMPTZ DEFAULT NOW(),
    updated_at       TIMESTAMPTZ DEFAULT NOW(),
    PRIMARY KEY (user_id, provider)
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_user_llm_keys_one_active ON user_llm_keys(user_id) WHERE active`,
  `ALTER TABLE user_llm_keys ENABLE ROW LEVEL SECURITY`,
  `DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='user_llm_keys' AND policyname='llm_keys_owner') THEN
      CREATE POLICY llm_keys_owner ON user_llm_keys
        USING (user_id = current_setting('app.current_user_id', true)::uuid);
    END IF;
  END $$`,

  // An Anthropic key made outside any workspace must name one on every request
  // (the anthropic-workspace-id header). The ID is not a secret, so it is kept
  // in the clear; NULL for every other key (ADR 0022).
  `ALTER TABLE user_llm_keys ADD COLUMN IF NOT EXISTS workspace_id TEXT`,

  // ── Who paid for an AI call (ADR 0022, phase 3) ─────────────────────────────
  // A call on the user's own key costs QuickMind nothing and draws no credit,
  // so its event keeps est_cost_usd = 0, credits = 0 and is_premium = false:
  // every cost cap, the premium pool, the Subscription screen and the admin
  // figures read those columns and stay about QuickMind's spend, untouched.
  // What the user's key spent is kept beside them in user_cost_usd.
  `ALTER TABLE usage_events ADD COLUMN IF NOT EXISTS paid_by TEXT NOT NULL DEFAULT 'quickmind'`,
  `ALTER TABLE usage_events ADD COLUMN IF NOT EXISTS user_cost_usd NUMERIC NOT NULL DEFAULT 0`,
  `ALTER TABLE usage ADD COLUMN IF NOT EXISTS user_cost_usd NUMERIC NOT NULL DEFAULT 0`,
  `ALTER TABLE usage_transactions ADD COLUMN IF NOT EXISTS user_cost_usd NUMERIC NOT NULL DEFAULT 0`,
  // NOT VALID: every existing row holds the default, so there is nothing to
  // check, and validating would scan the whole table under a lock.
  `DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'usage_events_paid_by_check') THEN
      ALTER TABLE usage_events ADD CONSTRAINT usage_events_paid_by_check CHECK (paid_by IN ('quickmind', 'user')) NOT VALID;
    END IF;
  END $$`,

  // ── Scheduled tasks (ADR 0023) ──────────────────────────────────────────────
  // A standing errand ("every morning, send me the garage sales near my
  // house"): the instruction, a cadence and a LOCAL time in the user's IANA
  // zone, so 8:00 stays 8:00 through daylight saving. Only next_run_at is an
  // instant. conversation_id is the chat the task was made in: opening the
  // task shows that chat with the task's updates woven in by time. Stopping a
  // task sets stopped_at and keeps its updates, so that chat still reads whole.
  `CREATE TABLE IF NOT EXISTS scheduled_tasks (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title           TEXT NOT NULL,
    prompt          TEXT NOT NULL,
    cadence         TEXT NOT NULL CHECK (cadence IN ('daily', 'weekdays', 'weekly')),
    weekday         SMALLINT CHECK (weekday BETWEEN 0 AND 6),
    local_time      TEXT NOT NULL,
    timezone        TEXT NOT NULL DEFAULT 'UTC',
    conversation_id TEXT,
    paused          BOOLEAN NOT NULL DEFAULT FALSE,
    next_run_at     TIMESTAMPTZ NOT NULL,
    running_since   TIMESTAMPTZ,
    last_run_at     TIMESTAMPTZ,
    last_status     TEXT,
    last_summary    TEXT,
    run_count       INTEGER NOT NULL DEFAULT 0,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_due ON scheduled_tasks(next_run_at) WHERE paused = false`,
  `CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_user ON scheduled_tasks(user_id, created_at)`,
  `ALTER TABLE scheduled_tasks ADD COLUMN IF NOT EXISTS stopped_at TIMESTAMPTZ`,
  // Why the last run did not go ahead (quota, plan_limit_ai, byok_key_required…),
  // so the Tasks page can say it. Null after a run that went ahead.
  `ALTER TABLE scheduled_tasks ADD COLUMN IF NOT EXISTS last_reason TEXT`,
  // One row per run. `delivered` is the desktop's notification bookkeeping: a
  // run that landed while the app was closed is still announced when it opens.
  `CREATE TABLE IF NOT EXISTS scheduled_task_runs (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    task_id     UUID NOT NULL REFERENCES scheduled_tasks(id) ON DELETE CASCADE,
    user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    ran_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    status      TEXT NOT NULL CHECK (status IN ('ok', 'skipped', 'error')),
    reason      TEXT,
    summary     TEXT,
    result      TEXT,
    sources     JSONB,
    delivered   BOOLEAN NOT NULL DEFAULT FALSE
  )`,
  `CREATE INDEX IF NOT EXISTS idx_scheduled_task_runs_task ON scheduled_task_runs(task_id, ran_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_scheduled_task_runs_undelivered ON scheduled_task_runs(user_id) WHERE delivered = false`,
  // The safety nets (ADR 0023): "Run now" is capped per task per day, so the
  // runs a person asked for are marked; updates older than 90 days are pruned
  // by age (scheduledTaskRunner.pruneOldRuns).
  `ALTER TABLE scheduled_task_runs ADD COLUMN IF NOT EXISTS manual BOOLEAN NOT NULL DEFAULT FALSE`,
  `CREATE INDEX IF NOT EXISTS idx_scheduled_task_runs_ran_at ON scheduled_task_runs(ran_at)`,

  // ── Companies (ADR 0037): the enterprise edition ──────────────────────────
  // A company is the one name and logo its people see in place of QuickMind's,
  // plus its license: seats, when it starts and ends, and active or paused.
  // QuickMind staff create it in the License Manager. The key is stored only as
  // a hash with its last group as a hint; the whole key is shown once.
  // ends_at is the first moment the license no longer works (the end of the
  // chosen day). The logo is a PNG kept here, so a company's own server later
  // carries it with the rest of its data.
  `CREATE TABLE IF NOT EXISTS companies (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name             TEXT NOT NULL,
    logo_png         BYTEA,
    logo_hash        TEXT,
    email_domains    TEXT[] NOT NULL DEFAULT '{}',
    domain_join      BOOLEAN NOT NULL DEFAULT FALSE,
    download_url     TEXT,
    license_key_hash TEXT UNIQUE,
    license_key_hint TEXT,
    seats            INTEGER NOT NULL CHECK (seats >= 1),
    starts_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    ends_at          TIMESTAMPTZ,
    status           TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused')),
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  // One company per person. An admin manages the company's people; a member
  // uses the app. What a person asks, dictates or records stays theirs: no
  // route lets an admin read it.
  `CREATE TABLE IF NOT EXISTS company_members (
    company_id  UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role        TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member')),
    joined_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    invited_by  UUID REFERENCES users(id) ON DELETE SET NULL,
    PRIMARY KEY (company_id, user_id)
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_company_members_user ON company_members(user_id)`,
  // An invitation is the way in (the company's email domain is the other, when
  // its admin allows it). It holds a seat while it waits. Accepting it is
  // signing in with the invited address, proved by an emailed code.
  `CREATE TABLE IF NOT EXISTS company_invites (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id  UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    email       TEXT NOT NULL,
    role        TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member')),
    invited_by  UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    sent_at     TIMESTAMPTZ,
    accepted_at TIMESTAMPTZ,
    revoked_at  TIMESTAMPTZ
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_company_invites_open ON company_invites(company_id, lower(email)) WHERE accepted_at IS NULL AND revoked_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS idx_company_invites_email ON company_invites(lower(email)) WHERE accepted_at IS NULL AND revoked_at IS NULL`,

  // ── A company's own AI key (ADR 0037, addendum 2026-11-02) ────────────────
  // One per company, set by the company's admins in its app (Settings ›
  // Organization); QuickMind staff see it, read-only, in the License Manager.
  // While it is here, every member's AI runs on it
  // (llmKeys.activeKeyForSubject), as a person's own key does (ADR 0022).
  // key_enc is AES-256-GCM like those, and key_hint (the last four characters)
  // is all that is ever shown. set_by is the admin who saved it. Row-level
  // security on with no policy: the API's role creates and owns the table and
  // reads it as before; any other role that can reach this database (the auth
  // server's, a read-only one) reads no row.
  `CREATE TABLE IF NOT EXISTS company_ai_keys (
    company_id       UUID PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
    provider         TEXT NOT NULL CHECK (provider IN ('openrouter', 'anthropic', 'openai')),
    key_enc          TEXT NOT NULL,
    key_hint         TEXT NOT NULL,
    status           TEXT NOT NULL DEFAULT 'ok' CHECK (status IN ('ok', 'invalid', 'no_credit')),
    workspace_id     TEXT,
    training_ack_at  TIMESTAMPTZ,
    set_by           UUID REFERENCES users(id) ON DELETE SET NULL,
    checked_at       TIMESTAMPTZ,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `ALTER TABLE company_ai_keys ADD COLUMN IF NOT EXISTS set_by UUID REFERENCES users(id) ON DELETE SET NULL`,
  `ALTER TABLE company_ai_keys ENABLE ROW LEVEL SECURITY`,
  // An organization's own data sources (MCP servers, ADR 0040): an admin adds
  // one once and everyone in the company can ask about it. sign_in 'shared'
  // (the default): everyone's lookups use the admin's sign-in, kept on this
  // row; 'each': every person connects their own account (company_mcp_tokens). The OAuth
  // client registered with the server is the company's, one for everyone.
  // enabled_tools: what the assistant may call by itself, chosen by an admin.
  // discovery: the SDK's whole OAuth discovery state (server metadata, the
  // protected resource), kept as it came: the parts the SDK checks on the next
  // sign-in and a token refresh are all in it.
  `CREATE TABLE IF NOT EXISTS company_mcp_servers (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id              UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    name                    TEXT NOT NULL,
    description             TEXT NOT NULL DEFAULT '',
    server_url              TEXT NOT NULL,
    sign_in                 TEXT NOT NULL DEFAULT 'shared' CHECK (sign_in IN ('each', 'shared')),
    status                  TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'connected', 'error')),
    last_error              TEXT,
    tools_cache             JSONB NOT NULL DEFAULT '[]',
    tools_cached_at         TIMESTAMPTZ,
    enabled_tools           JSONB NOT NULL DEFAULT '[]',
    discovery               JSONB,
    oauth_client_id         TEXT,
    oauth_client_secret     TEXT,
    access_token            TEXT,
    refresh_token           TEXT,
    expires_at              TIMESTAMPTZ,
    scope                   TEXT,
    connected_by            UUID REFERENCES users(id) ON DELETE SET NULL,
    added_by                UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(company_id, server_url)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_company_mcp_servers_company ON company_mcp_servers(company_id)`,
  // Its describe answer ("call describe first", Compass's sheet), read once
  // when the tools are listed and handed to every lookup (companyMcp.js).
  `ALTER TABLE company_mcp_servers ADD COLUMN IF NOT EXISTS guide TEXT`,
  `ALTER TABLE company_mcp_servers ADD COLUMN IF NOT EXISTS guide_at TIMESTAMPTZ`,
  `ALTER TABLE company_mcp_servers ENABLE ROW LEVEL SECURITY`,
  `CREATE TABLE IF NOT EXISTS company_mcp_tokens (
    server_id      UUID NOT NULL REFERENCES company_mcp_servers(id) ON DELETE CASCADE,
    user_id        UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    access_token   TEXT,
    refresh_token  TEXT,
    expires_at     TIMESTAMPTZ,
    scope          TEXT,
    status         TEXT NOT NULL DEFAULT 'connected' CHECK (status IN ('connected', 'error')),
    last_error     TEXT,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (server_id, user_id)
  )`,
  `ALTER TABLE company_mcp_tokens ENABLE ROW LEVEL SECURITY`,
  // A call on a company's key costs QuickMind nothing, like one on a person's
  // own key: est_cost_usd, credits and is_premium stay zero, its spend goes in
  // user_cost_usd, and paid_by says it was the company's. The check above
  // grows that value (dropped and added again, NOT VALID as before: nothing to
  // scan, since no row holds it yet).
  `DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'usage_events_paid_by_check'
                AND pg_get_constraintdef(oid) NOT LIKE '%company%') THEN
      ALTER TABLE usage_events DROP CONSTRAINT usage_events_paid_by_check;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'usage_events_paid_by_check') THEN
      ALTER TABLE usage_events ADD CONSTRAINT usage_events_paid_by_check CHECK (paid_by IN ('quickmind', 'user', 'company')) NOT VALID;
    END IF;
  END $$`,
  // ── What a company's admins decide for everyone (ADR 0037, addendum 2026-11-06)
  // Three switches in a company's app: screen context, MagicDot, and the running
  // apps listed in the + menu. Each is one of four choices: 'on-locked' (on, and
  // nobody can turn it off), 'on' (on until a person turns it off), 'off', and
  // 'off-locked'. No row is the defaults (companyPolicies.DEFAULTS): screen
  // context and MagicDot off, running apps on, none locked. *_at is when an
  // admin last CHANGED that one choice (NULL: never): the app lets a person's
  // own switch stand until then, and the admin's choice win after
  // (desktop/lib/companyPolicy.js). Row-level security on with no policy, like
  // the other company tables.
  `CREATE TABLE IF NOT EXISTS company_policies (
    company_id         UUID PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
    screen_context     TEXT NOT NULL DEFAULT 'off' CHECK (screen_context IN ('on-locked', 'on', 'off', 'off-locked')),
    magic_dot          TEXT NOT NULL DEFAULT 'off' CHECK (magic_dot IN ('on-locked', 'on', 'off', 'off-locked')),
    running_apps       TEXT NOT NULL DEFAULT 'on' CHECK (running_apps IN ('on-locked', 'on', 'off', 'off-locked')),
    screen_context_at  TIMESTAMPTZ,
    magic_dot_at       TIMESTAMPTZ,
    running_apps_at    TIMESTAMPTZ,
    updated_by         UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `ALTER TABLE company_policies ENABLE ROW LEVEL SECURITY`,
  // ── AI models & keys (ADR 0037, addendum 2026-11-06, phase 2) ─────────────
  // One key PER PROVIDER now (Anthropic, OpenAI, OpenRouter), not one per
  // company: the key is chosen per call by the model it runs
  // (companyModels.pickProvider). The existing row keeps its place.
  `DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'company_ai_keys'::regclass
                AND conname = 'company_ai_keys_pkey' AND pg_get_constraintdef(oid) NOT LIKE '%provider%') THEN
      ALTER TABLE company_ai_keys DROP CONSTRAINT company_ai_keys_pkey;
      ALTER TABLE company_ai_keys ADD CONSTRAINT company_ai_keys_pkey PRIMARY KEY (company_id, provider);
    END IF;
  END $$`,
  // Which model answers each kind of request ('auto': QuickMind's routing on
  // the keys present; 'per_task': the admins' choice for commands and chat,
  // quick actions, long documents and meetings, web answers, each a
  // companyModels.CHOICES id), and the monthly budget that only WARNS:
  // admins are emailed at budget_warn_pct and at the limit, once each a month
  // (budget_notified_month / _pct), and nobody's AI stops.
  `CREATE TABLE IF NOT EXISTS company_ai_settings (
    company_id             UUID PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
    models_mode            TEXT NOT NULL DEFAULT 'auto' CHECK (models_mode IN ('auto', 'per_task')),
    model_commands         TEXT,
    model_quick            TEXT,
    model_long             TEXT,
    model_web              TEXT,
    budget_usd             NUMERIC(12,2) CHECK (budget_usd IS NULL OR budget_usd > 0),
    budget_warn_pct        INTEGER NOT NULL DEFAULT 80 CHECK (budget_warn_pct IN (50, 80, 100)),
    budget_notified_month  TEXT,
    budget_notified_pct    INTEGER,
    updated_by             UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `ALTER TABLE company_ai_settings ENABLE ROW LEVEL SECURITY`,
  // ── The activity console (ADR 0037, addendum 2026-11-06, phase 3) ─────────
  // One row per request a company's person makes of the AI, failures too,
  // stamped with the company when it is written, so it stays the company's
  // after the person leaves (companyActivity.js). Details only, never what was
  // asked or answered: the feature, the model and the key it ran on, tokens,
  // what the company's keys spent, how long it took and how it ended, the
  // app's version, and the organization's data sources it asked (name, tool,
  // time, ok). Kept 120 days (jobs.js).
  `CREATE TABLE IF NOT EXISTS company_requests (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id        UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    user_id           UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    feature           TEXT NOT NULL,
    model             TEXT,
    key_provider      TEXT,
    paid_by           TEXT NOT NULL DEFAULT 'quickmind' CHECK (paid_by IN ('quickmind', 'company')),
    input_tokens      INTEGER NOT NULL DEFAULT 0,
    output_tokens     INTEGER NOT NULL DEFAULT 0,
    company_cost_usd  NUMERIC(14,6) NOT NULL DEFAULT 0,
    duration_ms       INTEGER,
    first_ms          INTEGER,
    status            TEXT NOT NULL CHECK (status IN ('ok', 'warn', 'error', 'stopped')),
    error_code        TEXT,
    error_text        TEXT,
    app_version       TEXT,
    app_platform      TEXT,
    sources           JSONB NOT NULL DEFAULT '[]'::jsonb
  )`,
  `CREATE INDEX IF NOT EXISTS idx_company_requests_company_time ON company_requests(company_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_company_requests_user_time ON company_requests(company_id, user_id, created_at DESC)`,
  `ALTER TABLE company_requests ENABLE ROW LEVEL SECURITY`,
  // What a company's admins changed: who, when, and what, in a sentence of
  // our own (companyAudit.js). Never a key, a token or anything secret.
  `CREATE TABLE IF NOT EXISTS company_audit (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id  UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    actor_id    UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    action      TEXT NOT NULL,
    summary     TEXT NOT NULL,
    meta        JSONB NOT NULL DEFAULT '{}'::jsonb
  )`,
  `CREATE INDEX IF NOT EXISTS idx_company_audit_company_time ON company_audit(company_id, created_at DESC)`,
  `ALTER TABLE company_audit ENABLE ROW LEVEL SECURITY`,
  // Each person's app as its last request described it (the x-qm-app and
  // x-qm-update headers): which version, on what, and whether its update is
  // downloaded or keeps failing. When they were last seen at all.
  `ALTER TABLE company_members ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ`,
  `ALTER TABLE company_members ADD COLUMN IF NOT EXISTS app_version TEXT`,
  `ALTER TABLE company_members ADD COLUMN IF NOT EXISTS app_platform TEXT`,
  `ALTER TABLE company_members ADD COLUMN IF NOT EXISTS app_update TEXT`,
  `ALTER TABLE company_members ADD COLUMN IF NOT EXISTS app_update_version TEXT`,
  // ── Microsoft 365 (ADR 0043) ──────────────────────────────────────────────
  // A company's own Microsoft app (ADR 0043 addendum 2026-11-08,
  // companyMicrosoftApp.js): registered by its IT in its own Microsoft Entra,
  // its three values pasted by an admin. The secret AES-256-GCM like an AI key,
  // its last four characters the only part shown; the IDs are not secrets.
  // status: what Microsoft last said about it. Row-level security on with no
  // policy, as for company_ai_keys.
  `CREATE TABLE IF NOT EXISTS company_ms365_apps (
    company_id   UUID PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
    client_id    TEXT NOT NULL CHECK (client_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
    tenant_id    TEXT NOT NULL CHECK (tenant_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
    secret_enc   TEXT NOT NULL,
    secret_hint  TEXT,
    status       TEXT NOT NULL DEFAULT 'ok' CHECK (status IN ('ok', 'secret_rejected', 'secret_expired', 'app_missing', 'tenant_missing')),
    set_by       UUID REFERENCES users(id) ON DELETE SET NULL,
    checked_at   TIMESTAMPTZ,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `ALTER TABLE company_ms365_apps ENABLE ROW LEVEL SECURITY`,

  // The files QuickMind made, kept a day so Save to Drive, an email with the
  // file and Save to OneDrive use the file as it was made, photos included,
  // instead of rebuilding it from its spec without them (generatedFiles.js,
  // 2026-11-08). Found by the spec's hash; pruned after a day (jobs.js),
  // cleared with a person's chats, gone with their account.
  `CREATE TABLE IF NOT EXISTS generated_files (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    spec_key    TEXT NOT NULL,
    filename    TEXT NOT NULL,
    mime        TEXT NOT NULL,
    size        INTEGER NOT NULL,
    bytes       BYTEA NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS generated_files_user_spec ON generated_files (user_id, spec_key, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS generated_files_created ON generated_files (created_at)`,
  `ALTER TABLE generated_files ENABLE ROW LEVEL SECURITY`,

  // Self-hosted servers' licenses (ADR 0047). onprem_licenses lives on
  // QuickMind's servers (the authority that signs); onprem_license_state on a
  // customer's own server (its last signed token, and the latest time it saw,
  // so a clock set back is noticed).
  `CREATE TABLE IF NOT EXISTS onprem_licenses (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name            TEXT NOT NULL,
    status          TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused')),
    seats           INTEGER NOT NULL CHECK (seats > 0),
    key_hash        TEXT NOT NULL UNIQUE,
    key_hint        TEXT NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_checkin_at TIMESTAMPTZ,
    last_version    TEXT,
    last_members    INTEGER,
    last_address    TEXT
  )`,
  `ALTER TABLE onprem_licenses ENABLE ROW LEVEL SECURITY`,
  `CREATE TABLE IF NOT EXISTS onprem_license_state (
    id           INTEGER PRIMARY KEY CHECK (id = 1),
    token        TEXT,
    last_seen_ms BIGINT NOT NULL DEFAULT 0,
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `ALTER TABLE onprem_license_state ENABLE ROW LEVEL SECURITY`,
];

async function runMigrations() {
  // Use a dedicated single client for migrations — avoids pooler connection issues.
  // Explicit params + explicit servername ensures SNI is sent correctly to Supabase Supavisor.
  // Same resolver the pool uses, so migrations can never authenticate with a
  // DIFFERENT credential than the app — which is precisely what happened when
  // DATABASE_URL held a stale copy of a rotated RDS password: migrations were
  // the first thing to touch the database, so the whole task died here.
  // It also decodes percent-encoded userinfo (or skips the URL entirely),
  // the trap that broke the first RDS boot.
  const { dbConnection } = require('./dbConfig');
  const dbConn = dbConnection();
  if (!dbConn) throw new Error('No database configured (set DB_HOST/DB_USER/DB_PASSWORD, or DATABASE_URL)');
  const host = dbConn.host;
  const client = new Pool({
    host,
    port:     dbConn.port,
    user:     dbConn.user,
    password: dbConn.password,
    database: dbConn.database,
    max: 1,
    // DB_SSL=false: same-host Postgres with no TLS (ADR 0019, and db.js).
    ssl: process.env.DB_SSL === 'false' ? false : { rejectUnauthorized: false, servername: host },
  });

  // ONE runner at a time, cluster-wide (ADR 0007 phase 2): ECS rolling
  // deploys boot replacement tasks alongside the old ones, and with
  // desired_count > 1 several tasks run migrations concurrently. The
  // statements are idempotent, but concurrent CREATE INDEX / guarded DO $$
  // blocks can still deadlock or fail transiently. A session-scoped advisory
  // lock serializes the runners; it dies with the session, so a crashed
  // runner can never wedge the next boot. NOTE: session locks need a real
  // session — direct Postgres or RDS (incl. RDS Proxy session pinning), not a
  // transaction-mode pooler (Supabase 6543) — which is exactly why scaling
  // beyond one task is gated on the RDS migration (see production.tfvars).
  const MIGRATION_LOCK_KEY = 727274001;

  const conn = await client.connect();   // hold ONE session for lock + work
  try {
    await conn.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
    for (const sql of STATEMENTS) {
      await conn.query(sql);
    }
    // The memory vectors' columns follow the embedding model while they are
    // empty (embeddings.js). Holding vectors of another size is not fatal to
    // boot: memory search falls back to keywords, and this says why.
    const vec = await alignVectorColumns((sql, params) => conn.query(sql, params), DIMS);
    for (const c of vec.changed) console.log(`[DB] memory vectors resized to the embedding model: ${c}`);
    for (const p of vec.problems) console.error(`[DB] ${p}`);
    // Env-driven plan overrides (operator-set), applied EVERY boot so pinned test
    // accounts survive the everyone-Pro backfill/default. Format:
    //   PLAN_OVERRIDES=freetest@example.com:free,maxtest@example.com:max
    // Parameterized (never string-interpolated) and best-effort — a bad entry or
    // a not-yet-signed-up email is skipped, never fatal to boot.
    // Default pins the two beta test accounts (freetest@ = Free, maxtest@ = Max)
    // so they're correctly capped the moment they sign up — no config needed. Set
    // the PLAN_OVERRIDES env to a different comma list to change/extend them.
    const overrides = (process.env.PLAN_OVERRIDES || 'freetest@gmail.com:free,maxtest@gmail.com:max')
      .split(',').map(s => s.trim()).filter(Boolean);
    for (const ov of overrides) {
      const i = ov.lastIndexOf(':');
      if (i < 1) continue;
      const email = ov.slice(0, i).trim();
      const plan = ov.slice(i + 1).trim().toLowerCase();
      if (!require('./config').PLAN_KEYS.includes(plan)) { console.warn(`[DB] plan override skipped (bad plan): ${ov}`); continue; }
      try {
        const r = await conn.query('UPDATE users SET plan = $1 WHERE LOWER(email) = LOWER($2)', [plan, email]);
        console.log(`[DB] plan override: ${email} → ${plan} (${r.rowCount} row${r.rowCount === 1 ? '' : 's'})`);
      } catch (e) { console.warn(`[DB] plan override failed for ${email}: ${e.message}`); }
    }
    console.log('[DB] Migrations complete');
  } finally {
    // Unlock explicitly (belt) — ending the session releases it anyway (braces).
    try { await conn.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]); } catch {}
    conn.release();
    await client.end();
  }
}

module.exports = { runMigrations, STATEMENTS };

// Run directly: node server/migrations.js
if (require.main === module) {
  require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
  runMigrations().then(() => process.exit(0)).catch(err => { console.error(err); process.exit(1); });
}
