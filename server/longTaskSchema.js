'use strict';

const STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS long_tasks (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id            UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    company_id         UUID REFERENCES companies(id) ON DELETE CASCADE,
    conversation_id    TEXT,
    kind               TEXT NOT NULL CHECK (kind IN ('data_job', 'research', 'calculation')),
    state              TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'running', 'done', 'failed', 'cancelled')),
    request            TEXT NOT NULL DEFAULT '',
    input              JSONB NOT NULL DEFAULT '{}'::jsonb,
    checkpoint         JSONB NOT NULL DEFAULT '{}'::jsonb,
    progress           TEXT,
    steps_done         INTEGER NOT NULL DEFAULT 0,
    steps_planned      INTEGER,
    cost_cap_usd       NUMERIC(12,6) NOT NULL,
    spent_usd          NUMERIC(12,6) NOT NULL DEFAULT 0,
    price_version      TEXT,
    wall_ms            INTEGER NOT NULL,
    sensitive          BOOLEAN NOT NULL DEFAULT FALSE,
    attempts           INTEGER NOT NULL DEFAULT 0,
    lease_until        TIMESTAMPTZ,
    runner             TEXT,
    cancel_requested   BOOLEAN NOT NULL DEFAULT FALSE,
    result_message_pos INTEGER,
    delivered          BOOLEAN NOT NULL DEFAULT FALSE,
    error              TEXT,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    started_at         TIMESTAMPTZ,
    finished_at        TIMESTAMPTZ,
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_long_tasks_open ON long_tasks(state, created_at) WHERE state IN ('queued', 'running')`,
  `CREATE INDEX IF NOT EXISTS idx_long_tasks_undelivered ON long_tasks(user_id, delivered) WHERE state IN ('done', 'failed', 'cancelled')`,
  `CREATE INDEX IF NOT EXISTS idx_long_tasks_user ON long_tasks(user_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_long_tasks_finished ON long_tasks(finished_at) WHERE finished_at IS NOT NULL`,
  `ALTER TABLE long_tasks ENABLE ROW LEVEL SECURITY`,
  `CREATE TABLE IF NOT EXISTS long_task_steps (
    id       BIGSERIAL PRIMARY KEY,
    task_id  UUID NOT NULL REFERENCES long_tasks(id) ON DELETE CASCADE,
    at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    kind     TEXT NOT NULL,
    label    TEXT NOT NULL,
    ok       BOOLEAN NOT NULL DEFAULT TRUE,
    ms       INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS idx_long_task_steps_task ON long_task_steps(task_id, id)`,
  `ALTER TABLE long_task_steps ENABLE ROW LEVEL SECURITY`,
];

module.exports = { STATEMENTS };
