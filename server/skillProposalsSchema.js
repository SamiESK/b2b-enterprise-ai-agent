'use strict';

function statements() {
  return [
    `CREATE TABLE IF NOT EXISTS skill_proposals (
      id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      company_id    UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
      hash          TEXT NOT NULL CHECK (hash ~ '^[0-9a-f]{64}$'),
      status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
      kind          TEXT NOT NULL DEFAULT 'analysis' CHECK (kind IN ('analysis', 'make')),
      program       TEXT CHECK (program IS NULL OR char_length(program) <= 20000),
      description   TEXT CHECK (description IS NULL OR char_length(description) <= 300),
      inputs        JSONB NOT NULL DEFAULT '[]'::jsonb,
      columns       JSONB NOT NULL DEFAULT '[]'::jsonb,
      outputs       JSONB NOT NULL DEFAULT '[]'::jsonb,
      skill_id      UUID REFERENCES company_skills(id) ON DELETE SET NULL,
      skill_version INTEGER,
      decided_by    UUID REFERENCES users(id) ON DELETE SET NULL,
      decided_at    TIMESTAMPTZ,
      first_seen    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_seen     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (company_id, hash)
    )`,
    'CREATE INDEX IF NOT EXISTS idx_skill_proposals_status ON skill_proposals(status, last_seen)',
    'ALTER TABLE skill_proposals ENABLE ROW LEVEL SECURITY',
    `CREATE TABLE IF NOT EXISTS skill_proposal_sightings (
      proposal_id  UUID NOT NULL REFERENCES skill_proposals(id) ON DELETE CASCADE,
      user_id      UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      seen         INTEGER NOT NULL DEFAULT 1 CHECK (seen >= 1),
      last_seen    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (proposal_id, user_id)
    )`,
    'CREATE INDEX IF NOT EXISTS idx_skill_proposal_sightings_user ON skill_proposal_sightings(user_id)',
    'ALTER TABLE skill_proposal_sightings ENABLE ROW LEVEL SECURITY',
    `CREATE TABLE IF NOT EXISTS skill_proposal_skips (
      company_id  UUID PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
      held_data   INTEGER NOT NULL DEFAULT 0 CHECK (held_data >= 0),
      last_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    'ALTER TABLE skill_proposal_skips ENABLE ROW LEVEL SECURITY',
    `CREATE TABLE IF NOT EXISTS company_skill_scripts (
      skill_id     UUID NOT NULL,
      version      INTEGER NOT NULL,
      script       TEXT NOT NULL CHECK (char_length(script) BETWEEN 1 AND 20000),
      inputs       JSONB NOT NULL DEFAULT '[]'::jsonb,
      columns      JSONB NOT NULL DEFAULT '[]'::jsonb,
      outputs      JSONB NOT NULL DEFAULT '[]'::jsonb,
      source_hash  TEXT,
      created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (skill_id, version),
      FOREIGN KEY (skill_id, version) REFERENCES company_skill_versions(skill_id, version) ON DELETE CASCADE
    )`,
    'ALTER TABLE company_skill_scripts ENABLE ROW LEVEL SECURITY',
    `CREATE OR REPLACE FUNCTION company_skill_script_frozen() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE r RECORD;
    BEGIN
      IF TG_OP = 'INSERT' THEN r := NEW; ELSE r := OLD; END IF;
      IF EXISTS (SELECT 1 FROM company_skill_versions v WHERE v.skill_id = r.skill_id AND v.version = r.version AND v.published_at IS NOT NULL) THEN
        RAISE EXCEPTION 'the program of a published skill version cannot be changed' USING ERRCODE = 'check_violation';
      END IF;
      IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
      RETURN NEW;
    END $$`,
    'DROP TRIGGER IF EXISTS company_skill_script_frozen ON company_skill_scripts',
    `CREATE TRIGGER company_skill_script_frozen BEFORE INSERT OR UPDATE OR DELETE ON company_skill_scripts
       FOR EACH ROW EXECUTE FUNCTION company_skill_script_frozen()`,
  ];
}

module.exports = { statements };
