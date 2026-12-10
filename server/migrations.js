const { Pool } = require('pg');
const { embeddingDims, alignVectorColumns } = require('./embeddings');

const DIMS = embeddingDims();

const STATEMENTS = [
  `CREATE EXTENSION IF NOT EXISTS vector`,

  `CREATE TABLE IF NOT EXISTS users (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    supabase_id TEXT UNIQUE NOT NULL,
    email       TEXT,
    name        TEXT,
    created_at  TIMESTAMPTZ DEFAULT NOW(),
    updated_at  TIMESTAMPTZ DEFAULT NOW()
  )`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_url TEXT`,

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
  `ALTER TABLE messages ADD COLUMN IF NOT EXISTS context_label TEXT`,
  `ALTER TABLE messages ADD COLUMN IF NOT EXISTS context_icon  TEXT`,
  `ALTER TABLE messages ADD COLUMN IF NOT EXISTS images JSONB`,
  `ALTER TABLE messages ADD COLUMN IF NOT EXISTS sources JSONB`,
  `ALTER TABLE messages ADD COLUMN IF NOT EXISTS pictures JSONB`,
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

  `CREATE TABLE IF NOT EXISTS dictionary (
    id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    word       TEXT NOT NULL,
    created_at TIMESTAMPTZ DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_dictionary_user_id ON dictionary(user_id, created_at DESC)`,
  `ALTER TABLE dictionary ADD COLUMN IF NOT EXISTS sounds_like TEXT`,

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
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_user_rules_user_client ON user_rules(user_id, client_id) WHERE client_id IS NOT NULL`,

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

  `DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                   WHERE table_name='memory_chunks' AND column_name='content_hash') THEN
      ALTER TABLE memory_chunks ADD COLUMN content_hash TEXT;
    END IF;
  END $$`,

  `CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_chunks_dedup
   ON memory_chunks(user_id, source_ref, content_hash)
   WHERE source_ref IS NOT NULL AND content_hash IS NOT NULL`,

  `DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                   WHERE table_name='user_memory' AND column_name='memory_type') THEN
      ALTER TABLE user_memory ADD COLUMN memory_type TEXT NOT NULL DEFAULT 'fact';
    END IF;
  END $$`,

  `CREATE INDEX IF NOT EXISTS idx_user_memory_type ON user_memory(user_id, memory_type, created_at DESC)`,

  `UPDATE user_memory SET memory_type = 'fact' WHERE memory_type IS NULL`,

  `ALTER TABLE memory_chunks ADD COLUMN IF NOT EXISTS superseded_at TIMESTAMPTZ`,
  `ALTER TABLE user_memory   ADD COLUMN IF NOT EXISTS superseded_at TIMESTAMPTZ`,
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


  `ALTER TABLE users              ENABLE ROW LEVEL SECURITY`,
  `ALTER TABLE conversations      ENABLE ROW LEVEL SECURITY`,
  `ALTER TABLE messages           ENABLE ROW LEVEL SECURITY`,
  `ALTER TABLE user_memory        ENABLE ROW LEVEL SECURITY`,
  `ALTER TABLE user_settings      ENABLE ROW LEVEL SECURITY`,
  `ALTER TABLE usage              ENABLE ROW LEVEL SECURITY`,
  `ALTER TABLE support_tickets    ENABLE ROW LEVEL SECURITY`,
  `ALTER TABLE snippets           ENABLE ROW LEVEL SECURITY`,

  `DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='users' AND policyname='users_own_row') THEN
      CREATE POLICY users_own_row ON users
        USING (id = current_setting('app.current_user_id', true)::uuid);
    END IF;
  END $$`,

  `DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='conversations' AND policyname='conversations_owner') THEN
      CREATE POLICY conversations_owner ON conversations
        USING (user_id = current_setting('app.current_user_id', true)::uuid);
    END IF;
  END $$`,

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

  `DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='user_memory' AND policyname='user_memory_owner') THEN
      CREATE POLICY user_memory_owner ON user_memory
        USING (user_id = current_setting('app.current_user_id', true)::uuid);
    END IF;
  END $$`,

  `DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='user_settings' AND policyname='user_settings_owner') THEN
      CREATE POLICY user_settings_owner ON user_settings
        USING (user_id = current_setting('app.current_user_id', true)::uuid);
    END IF;
  END $$`,

  `DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='usage' AND policyname='usage_owner') THEN
      CREATE POLICY usage_owner ON usage
        USING (user_id = current_setting('app.current_user_id', true)::uuid);
    END IF;
  END $$`,

  `DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='support_tickets' AND policyname='tickets_owner') THEN
      CREATE POLICY tickets_owner ON support_tickets
        USING (user_id = current_setting('app.current_user_id', true)::uuid);
    END IF;
  END $$`,

  `DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='snippets' AND policyname='snippets_owner') THEN
      CREATE POLICY snippets_owner ON snippets
        USING (user_id = current_setting('app.current_user_id', true)::uuid);
    END IF;
  END $$`,

  `ALTER TABLE memory_chunks ENABLE ROW LEVEL SECURITY`,

  `DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='memory_chunks' AND policyname='memory_chunks_owner') THEN
      CREATE POLICY memory_chunks_owner ON memory_chunks
        USING (user_id = current_setting('app.current_user_id', true)::uuid);
    END IF;
  END $$`,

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

  `DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                   WHERE table_name='dictation_pairs' AND column_name='cleanup_path') THEN
      ALTER TABLE dictation_pairs ADD COLUMN cleanup_path TEXT;
    END IF;
  END $$`,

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

  `ALTER TABLE meetings ADD COLUMN IF NOT EXISTS live_notes JSONB`,

  `ALTER TABLE meetings ENABLE ROW LEVEL SECURITY`,

  `DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='meetings' AND policyname='meetings_owner') THEN
      CREATE POLICY meetings_owner ON meetings
        USING (user_id = current_setting('app.current_user_id', true)::uuid);
    END IF;
  END $$`,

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
  `ALTER TABLE reminders ADD COLUMN IF NOT EXISTS read_at TIMESTAMPTZ`,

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

  `ALTER TABLE users ADD COLUMN IF NOT EXISTS plan TEXT NOT NULL DEFAULT 'free'`,
  `ALTER TABLE usage_events ADD COLUMN IF NOT EXISTS transaction_id UUID`,
  `ALTER TABLE usage_events ADD COLUMN IF NOT EXISTS credits    NUMERIC NOT NULL DEFAULT 0`,
  `ALTER TABLE usage_events ADD COLUMN IF NOT EXISTS is_premium BOOLEAN NOT NULL DEFAULT false`,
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

  `CREATE TABLE IF NOT EXISTS _plan_backfill_v1 (done BOOLEAN)`,
  `DO $$ BEGIN
     IF NOT EXISTS (SELECT 1 FROM _plan_backfill_v1) THEN
       UPDATE users SET plan = 'pro' WHERE plan = 'free';
       INSERT INTO _plan_backfill_v1 VALUES (true);
     END IF;
   END $$`,
  `ALTER TABLE users ALTER COLUMN plan SET DEFAULT 'pro'`,

  `ALTER TABLE users ALTER COLUMN plan SET DEFAULT 'free'`,

  `ALTER TABLE users ADD COLUMN IF NOT EXISTS onboarded_at TIMESTAMPTZ`,

  `ALTER TABLE users ADD COLUMN IF NOT EXISTS about_role        TEXT`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS about_role_other  TEXT`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS about_use_cases   TEXT[]`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS about_heard_from  TEXT`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS about_heard_other TEXT`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS about_skipped     BOOLEAN`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS about_answered_at TIMESTAMPTZ`,

  `ALTER TABLE users ADD COLUMN IF NOT EXISTS stripe_customer_id     TEXT`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS stripe_subscription_id TEXT`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS subscription_status    TEXT`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS current_period_end     TIMESTAMPTZ`,
  `CREATE INDEX IF NOT EXISTS idx_users_stripe_customer ON users(stripe_customer_id)`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS subscription_cancel_at TIMESTAMPTZ`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS payment_failed_at TIMESTAMPTZ`,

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

  `CREATE TABLE IF NOT EXISTS daily_briefs (
    id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    brief_date DATE NOT NULL,
    brief      JSONB NOT NULL,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE(user_id, brief_date)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_daily_briefs_user_date ON daily_briefs(user_id, brief_date DESC)`,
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
  `CREATE TABLE IF NOT EXISTS mfa_recovery_codes (
    id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    code_hash  TEXT NOT NULL,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    used_at    TIMESTAMPTZ
  )`,
  `CREATE INDEX IF NOT EXISTS idx_mfa_recovery_codes_user ON mfa_recovery_codes(user_id)`,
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

  `UPDATE quickdot_prompts
      SET prompt = 'Lightly polish this text — fix awkward phrasing, tighten it up, and correct any errors. Keep the vocabulary, tone, and phrasing natural and casual, exactly how the writer would actually say it. Don''t make it sound more formal, sophisticated, or ''written by AI.'' Output only the rewritten text, no preamble.',
          updated_at = NOW()
    WHERE id = 'polish'
      AND is_builtin = true
      AND prompt = 'Polish this text to be clearer, more concise, and true to the writer''s voice. Output only the rewritten text, no preamble.'`,

  `DELETE FROM user_integrations WHERE provider = 'zoom'`,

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
  `CREATE TABLE IF NOT EXISTS connector_pending (
    id         TEXT PRIMARY KEY,
    kind       TEXT NOT NULL,
    data       TEXT NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL
  )`,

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

  `DO $$ BEGIN
     CREATE EXTENSION IF NOT EXISTS pg_trgm;
   EXCEPTION WHEN OTHERS THEN
     RAISE NOTICE 'pg_trgm unavailable (%), keyword retrieval stays unindexed', SQLERRM;
   END $$`,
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

  `ALTER TABLE user_llm_keys ADD COLUMN IF NOT EXISTS workspace_id TEXT`,

  `ALTER TABLE usage_events ADD COLUMN IF NOT EXISTS paid_by TEXT NOT NULL DEFAULT 'quickmind'`,
  `ALTER TABLE usage_events ADD COLUMN IF NOT EXISTS user_cost_usd NUMERIC NOT NULL DEFAULT 0`,
  `ALTER TABLE usage ADD COLUMN IF NOT EXISTS user_cost_usd NUMERIC NOT NULL DEFAULT 0`,
  `ALTER TABLE usage_transactions ADD COLUMN IF NOT EXISTS user_cost_usd NUMERIC NOT NULL DEFAULT 0`,
  `DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'usage_events_paid_by_check') THEN
      ALTER TABLE usage_events ADD CONSTRAINT usage_events_paid_by_check CHECK (paid_by IN ('quickmind', 'user')) NOT VALID;
    END IF;
  END $$`,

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
  `ALTER TABLE scheduled_tasks ADD COLUMN IF NOT EXISTS last_reason TEXT`,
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
  `ALTER TABLE scheduled_task_runs ADD COLUMN IF NOT EXISTS manual BOOLEAN NOT NULL DEFAULT FALSE`,
  `CREATE INDEX IF NOT EXISTS idx_scheduled_task_runs_ran_at ON scheduled_task_runs(ran_at)`,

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
  `CREATE TABLE IF NOT EXISTS company_members (
    company_id  UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role        TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member')),
    joined_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    invited_by  UUID REFERENCES users(id) ON DELETE SET NULL,
    PRIMARY KEY (company_id, user_id)
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_company_members_user ON company_members(user_id)`,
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
  `DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'usage_events_paid_by_check'
                AND pg_get_constraintdef(oid) NOT LIKE '%company%') THEN
      ALTER TABLE usage_events DROP CONSTRAINT usage_events_paid_by_check;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'usage_events_paid_by_check') THEN
      ALTER TABLE usage_events ADD CONSTRAINT usage_events_paid_by_check CHECK (paid_by IN ('quickmind', 'user', 'company')) NOT VALID;
    END IF;
  END $$`,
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
  `DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'company_ai_keys'::regclass
                AND conname = 'company_ai_keys_pkey' AND pg_get_constraintdef(oid) NOT LIKE '%provider%') THEN
      ALTER TABLE company_ai_keys DROP CONSTRAINT company_ai_keys_pkey;
      ALTER TABLE company_ai_keys ADD CONSTRAINT company_ai_keys_pkey PRIMARY KEY (company_id, provider);
    END IF;
  END $$`,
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
  `ALTER TABLE company_ai_settings ADD COLUMN IF NOT EXISTS web_search JSONB NOT NULL DEFAULT '{}'::jsonb`,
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
  `ALTER TABLE company_members ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ`,
  `ALTER TABLE company_members ADD COLUMN IF NOT EXISTS app_version TEXT`,
  `ALTER TABLE company_members ADD COLUMN IF NOT EXISTS app_platform TEXT`,
  `ALTER TABLE company_members ADD COLUMN IF NOT EXISTS app_update TEXT`,
  `ALTER TABLE company_members ADD COLUMN IF NOT EXISTS app_update_version TEXT`,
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
  `CREATE TABLE IF NOT EXISTS company_features (
    company_id  UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    feature     TEXT NOT NULL CHECK (feature ~ '^[a-zA-Z][a-zA-Z0-9]{0,39}$'),
    enabled     BOOLEAN NOT NULL,
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (company_id, feature)
  )`,
  `ALTER TABLE company_features ENABLE ROW LEVEL SECURITY`,
  `ALTER TABLE companies ADD COLUMN IF NOT EXISTS agent_name TEXT`,
  `CREATE TABLE IF NOT EXISTS usage_calls (
    id                 BIGSERIAL PRIMARY KEY,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    request_id         UUID,
    conversation_id    TEXT,
    company_id         UUID,
    user_id            UUID,
    feature            TEXT,
    label              TEXT NOT NULL,
    provider           TEXT,
    route              TEXT,
    model_asked        TEXT,
    model_used         TEXT,
    input_tokens       INTEGER NOT NULL DEFAULT 0,
    output_tokens      INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens  INTEGER NOT NULL DEFAULT 0,
    cache_write_tokens INTEGER NOT NULL DEFAULT 0,
    thinking_tokens    INTEGER,
    web_searches       INTEGER NOT NULL DEFAULT 0,
    token_source       TEXT NOT NULL DEFAULT 'provider' CHECK (token_source IN ('provider', 'estimate')),
    duration_ms        INTEGER,
    first_ms           INTEGER,
    status             TEXT NOT NULL DEFAULT 'ok',
    price_version      TEXT,
    cost_usd           NUMERIC(16,8)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_usage_calls_time ON usage_calls(created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_usage_calls_company_time ON usage_calls(company_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_usage_calls_request ON usage_calls(request_id)`,
  `ALTER TABLE usage_calls ENABLE ROW LEVEL SECURITY`,
  `CREATE TABLE IF NOT EXISTS usage_tool_calls (
    id               BIGSERIAL PRIMARY KEY,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    request_id       UUID,
    conversation_id  TEXT,
    company_id       UUID,
    user_id          UUID,
    feature          TEXT,
    tool_kind        TEXT NOT NULL CHECK (tool_kind IN ('data_source', 'tool', 'web_search', 'sandbox', 'file')),
    source           TEXT,
    tool             TEXT,
    count            INTEGER NOT NULL DEFAULT 1,
    duration_ms      INTEGER,
    ok               BOOLEAN NOT NULL DEFAULT true,
    bytes            INTEGER,
    cpu_seconds      NUMERIC(12,3)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_usage_tool_calls_time ON usage_tool_calls(created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_usage_tool_calls_request ON usage_tool_calls(request_id)`,
  `ALTER TABLE usage_tool_calls ENABLE ROW LEVEL SECURITY`,
  `CREATE TABLE IF NOT EXISTS usage_monthly (
    month              DATE NOT NULL,
    company_id         TEXT NOT NULL DEFAULT '',
    kind               TEXT NOT NULL CHECK (kind IN ('call', 'tool')),
    feature            TEXT NOT NULL DEFAULT '',
    label              TEXT NOT NULL DEFAULT '',
    provider           TEXT NOT NULL DEFAULT '',
    route              TEXT NOT NULL DEFAULT '',
    model              TEXT NOT NULL DEFAULT '',
    tool               TEXT NOT NULL DEFAULT '',
    rows               BIGINT NOT NULL DEFAULT 0,
    input_tokens       BIGINT NOT NULL DEFAULT 0,
    output_tokens      BIGINT NOT NULL DEFAULT 0,
    cache_read_tokens  BIGINT NOT NULL DEFAULT 0,
    cache_write_tokens BIGINT NOT NULL DEFAULT 0,
    web_searches       BIGINT NOT NULL DEFAULT 0,
    cost_usd           NUMERIC(18,8) NOT NULL DEFAULT 0,
    unpriced_rows      BIGINT NOT NULL DEFAULT 0,
    duration_ms        BIGINT NOT NULL DEFAULT 0,
    bytes              BIGINT NOT NULL DEFAULT 0,
    cpu_seconds        NUMERIC(16,3) NOT NULL DEFAULT 0,
    PRIMARY KEY (month, company_id, kind, feature, label, provider, route, model, tool)
  )`,
  `ALTER TABLE usage_monthly ENABLE ROW LEVEL SECURITY`,
  `CREATE TABLE IF NOT EXISTS usage_ledger_secret (
    id         INTEGER PRIMARY KEY CHECK (id = 1),
    secret     TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `ALTER TABLE usage_ledger_secret ENABLE ROW LEVEL SECURITY`,
  `CREATE INDEX IF NOT EXISTS idx_usage_calls_user ON usage_calls(user_id)`,
  `CREATE INDEX IF NOT EXISTS idx_usage_tool_calls_user ON usage_tool_calls(user_id)`,
  `CREATE INDEX IF NOT EXISTS idx_usage_tool_calls_company_time ON usage_tool_calls(company_id, created_at)`,
  `ALTER TABLE usage_monthly ADD COLUMN IF NOT EXISTS failed_rows BIGINT NOT NULL DEFAULT 0`,
  `UPDATE usage_monthly SET failed_rows = failed_rows + unpriced_rows, unpriced_rows = 0 WHERE kind = 'tool' AND unpriced_rows <> 0`,
  `CREATE TABLE IF NOT EXISTS company_prompts (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id       UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    title            TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 80),
    prompt           TEXT NOT NULL CHECK (char_length(prompt) BETWEEN 1 AND 4000),
    attachment_hint  TEXT CHECK (attachment_hint IS NULL OR char_length(attachment_hint) <= 200),
    enabled          BOOLEAN NOT NULL DEFAULT TRUE,
    position         INTEGER NOT NULL DEFAULT 0,
    created_by       UUID REFERENCES users(id) ON DELETE SET NULL,
    updated_by       UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_company_prompts_company ON company_prompts(company_id, position)`,
  `ALTER TABLE company_prompts ENABLE ROW LEVEL SECURITY`,
  `ALTER TABLE company_prompts DROP COLUMN IF EXISTS audience`,
  `CREATE TABLE IF NOT EXISTS usage_unmet (
    id          BIGSERIAL PRIMARY KEY,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    request_id  UUID,
    company_id  UUID,
    user_id     UUID,
    feature     TEXT,
    kind        TEXT NOT NULL CHECK (kind ~ '^[a-z_]{1,40}$')
  )`,
  `CREATE INDEX IF NOT EXISTS idx_usage_unmet_company_time ON usage_unmet(company_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_usage_unmet_user ON usage_unmet(user_id)`,
  `ALTER TABLE usage_unmet ENABLE ROW LEVEL SECURITY`,
  `DO $$ BEGIN
    IF to_regclass('conversations') IS NOT NULL AND to_regclass('companies') IS NOT NULL THEN
      CREATE TABLE IF NOT EXISTS canvas_versions (
        id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        user_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        company_id      UUID REFERENCES companies(id) ON DELETE CASCADE,
        version         INTEGER NOT NULL CHECK (version >= 1),
        content         TEXT NOT NULL,
        made_by         TEXT NOT NULL CHECK (made_by IN ('person', 'agent', 'file', 'restore')),
        note            TEXT,
        created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (conversation_id, version)
      );
      CREATE INDEX IF NOT EXISTS idx_canvas_versions_user ON canvas_versions(user_id);
      CREATE INDEX IF NOT EXISTS idx_canvas_versions_company ON canvas_versions(company_id);
      ALTER TABLE canvas_versions ENABLE ROW LEVEL SECURITY;
    END IF;
  END $$`,
  `CREATE TABLE IF NOT EXISTS company_brand_kits (
    company_id        UUID PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
    enabled           BOOLEAN NOT NULL DEFAULT TRUE,
    primary_color     TEXT CHECK (primary_color IS NULL OR primary_color ~ '^[0-9A-F]{6}$'),
    accent_color      TEXT CHECK (accent_color IS NULL OR accent_color ~ '^[0-9A-F]{6}$'),
    heading_font      TEXT CHECK (heading_font IS NULL OR char_length(heading_font) <= 40),
    body_font         TEXT CHECK (body_font IS NULL OR char_length(body_font) <= 40),
    footer_text       TEXT CHECK (footer_text IS NULL OR char_length(footer_text) <= 100),
    logo_every_slide  BOOLEAN NOT NULL DEFAULT FALSE,
    logo              BYTEA CHECK (logo IS NULL OR octet_length(logo) <= 1048576),
    logo_mime         TEXT CHECK (logo_mime IS NULL OR logo_mime IN ('image/png', 'image/jpeg')),
    logo_hash         TEXT,
    logo_width        INTEGER,
    logo_height       INTEGER,
    updated_by        UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `ALTER TABLE company_brand_kits ENABLE ROW LEVEL SECURITY`,
  `CREATE TABLE IF NOT EXISTS company_skills (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id         UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    slug               TEXT NOT NULL CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,39}$'),
    name               TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 60),
    status             TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'archived')),
    published_version  INTEGER,
    position           INTEGER NOT NULL DEFAULT 0,
    created_by         UUID REFERENCES users(id) ON DELETE SET NULL,
    updated_by         UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (company_id, slug)
  )`,
  `ALTER TABLE company_skills ENABLE ROW LEVEL SECURITY`,
  `CREATE TABLE IF NOT EXISTS company_skill_versions (
    skill_id        UUID NOT NULL REFERENCES company_skills(id) ON DELETE CASCADE,
    version         INTEGER NOT NULL CHECK (version >= 1),
    description     TEXT NOT NULL DEFAULT '' CHECK (char_length(description) <= 300),
    instructions    TEXT NOT NULL DEFAULT '' CHECK (char_length(instructions) <= 8000),
    reference_text  TEXT NOT NULL DEFAULT '' CHECK (char_length(reference_text) <= 12000),
    required_text   TEXT NOT NULL DEFAULT '' CHECK (char_length(required_text) <= 2000),
    required_tools  JSONB NOT NULL DEFAULT '{}'::jsonb,
    output          JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_by      UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    published_at    TIMESTAMPTZ,
    PRIMARY KEY (skill_id, version)
  )`,
  `ALTER TABLE company_skill_versions ENABLE ROW LEVEL SECURITY`,
  `CREATE TABLE IF NOT EXISTS company_skill_blobs (
    skill_id    UUID NOT NULL REFERENCES company_skills(id) ON DELETE CASCADE,
    sha256      TEXT NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
    size        INTEGER NOT NULL CHECK (size > 0 AND size <= 5242880),
    bytes       BYTEA NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (skill_id, sha256)
  )`,
  `ALTER TABLE company_skill_blobs ENABLE ROW LEVEL SECURITY`,
  `CREATE TABLE IF NOT EXISTS company_skill_files (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    skill_id      UUID NOT NULL,
    version       INTEGER NOT NULL,
    kind          TEXT NOT NULL DEFAULT 'template' CHECK (kind IN ('template')),
    filename      TEXT NOT NULL CHECK (filename ~ '^[A-Za-z0-9][A-Za-z0-9 ._()-]{0,99}[.](docx|xlsx|pptx)$'),
    mime          TEXT NOT NULL,
    size          INTEGER NOT NULL CHECK (size > 0 AND size <= 5242880),
    sha256        TEXT NOT NULL,
    markers       JSONB NOT NULL DEFAULT '[]'::jsonb,
    checks        JSONB NOT NULL DEFAULT '{}'::jsonb,
    text_extract  TEXT,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    FOREIGN KEY (skill_id, version) REFERENCES company_skill_versions(skill_id, version) ON DELETE CASCADE,
    UNIQUE (skill_id, version, filename)
  )`,
  `ALTER TABLE company_skill_files ENABLE ROW LEVEL SECURITY`,
  `DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'company_skill_files' AND column_name = 'bytes') THEN
      INSERT INTO company_skill_blobs (skill_id, sha256, size, bytes)
        SELECT DISTINCT ON (skill_id, sha256) skill_id, sha256, size, bytes FROM company_skill_files WHERE bytes IS NOT NULL ORDER BY skill_id, sha256, created_at DESC
        ON CONFLICT (skill_id, sha256) DO NOTHING;
      ALTER TABLE company_skill_files DROP COLUMN bytes;
    END IF;
  END $$`,
  `DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'company_skill_files_blob_fkey') THEN
      ALTER TABLE company_skill_files ADD CONSTRAINT company_skill_files_blob_fkey
        FOREIGN KEY (skill_id, sha256) REFERENCES company_skill_blobs(skill_id, sha256);
    END IF;
  END $$`,
  `CREATE OR REPLACE FUNCTION company_skill_version_frozen() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    IF TG_OP = 'UPDATE' AND OLD.created_by IS NOT NULL AND NEW.created_by IS NULL
       AND (to_jsonb(NEW) - 'created_by') = (to_jsonb(OLD) - 'created_by') THEN
      RETURN NEW;
    END IF;
    IF OLD.published_at IS NOT NULL AND EXISTS (SELECT 1 FROM company_skills WHERE id = OLD.skill_id) THEN
      RAISE EXCEPTION 'a published skill version cannot be changed' USING ERRCODE = 'check_violation';
    END IF;
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END $$`,
  `CREATE OR REPLACE TRIGGER company_skill_version_frozen BEFORE UPDATE OR DELETE ON company_skill_versions
     FOR EACH ROW EXECUTE FUNCTION company_skill_version_frozen()`,
  `CREATE OR REPLACE FUNCTION company_skill_file_frozen() RETURNS trigger LANGUAGE plpgsql AS $$
  DECLARE r RECORD;
  BEGIN
    IF TG_OP = 'INSERT' THEN r := NEW; ELSE r := OLD; END IF;
    IF EXISTS (SELECT 1 FROM company_skill_versions v WHERE v.skill_id = r.skill_id AND v.version = r.version AND v.published_at IS NOT NULL) THEN
      RAISE EXCEPTION 'the files of a published skill version cannot be changed' USING ERRCODE = 'check_violation';
    END IF;
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END $$`,
  `CREATE OR REPLACE TRIGGER company_skill_file_frozen BEFORE INSERT OR UPDATE OR DELETE ON company_skill_files
     FOR EACH ROW EXECUTE FUNCTION company_skill_file_frozen()`,
  `ALTER TABLE company_prompts ADD COLUMN IF NOT EXISTS skill_id UUID REFERENCES company_skills(id) ON DELETE SET NULL`,
  ...require('./skillProposalsSchema').statements(),
  ...require('./library/schema').statements(DIMS),
  ...require('./longTaskSchema').STATEMENTS,
  ...require('./textNormalize').SEARCH_TEXT_MIGRATIONS,
];

async function runMigrations() {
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
    ssl: process.env.DB_SSL === 'false' ? false : { rejectUnauthorized: false, servername: host },
  });

  const MIGRATION_LOCK_KEY = 727274001;

  const conn = await client.connect();
  try {
    await conn.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
    for (const sql of STATEMENTS) {
      await conn.query(sql);
    }
    const vec = await alignVectorColumns((sql, params) => conn.query(sql, params), DIMS);
    for (const c of vec.changed) console.log(`[DB] memory vectors resized to the embedding model: ${c}`);
    for (const p of vec.problems) console.error(`[DB] ${p}`);
    const overrides = (process.env.PLAN_OVERRIDES || 'freetest@gmail.com:free,maxtest@gmail.com:max')
      .split(',').map(s => s.trim()).filter(Boolean);
    for (const ov of overrides) {
      const i = ov.lastIndexOf(':');
      if (i < 1) continue;
      const email = ov.slice(0, i).trim();
      const plan = ov.slice(i + 1).trim().toLowerCase();
      if (!require('./config').PLAN_KEYS.includes(plan)) { console.warn(`[DB] plan override skipped (bad plan): ${plan}`); continue; }
      try {
        const r = await conn.query('UPDATE users SET plan = $1 WHERE LOWER(email) = LOWER($2)', [plan, email]);
        console.log(`[DB] plan override → ${plan} (${r.rowCount} row${r.rowCount === 1 ? '' : 's'})`);
      } catch (e) { console.warn(`[DB] plan override to ${plan} failed: ${e.message}`); }
    }
    console.log('[DB] Migrations complete');
  } finally {
    try { await conn.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]); } catch {}
    conn.release();
    await client.end();
  }
}

module.exports = { runMigrations, STATEMENTS };

if (require.main === module) {
  require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
  runMigrations().then(() => process.exit(0)).catch(err => { console.error(err); process.exit(1); });
}
