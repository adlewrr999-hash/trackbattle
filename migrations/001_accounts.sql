BEGIN;
CREATE SCHEMA IF NOT EXISTS trackbattle_private;
REVOKE ALL ON SCHEMA trackbattle_private FROM PUBLIC, anon, authenticated;
CREATE TABLE IF NOT EXISTS trackbattle_private.battles (
    id text PRIMARY KEY, owner text NOT NULL, state text NOT NULL, public integer NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS trackbattle_public_battles ON trackbattle_private.battles (created_at DESC) WHERE public = 1;
CREATE TABLE IF NOT EXISTS trackbattle_private.votes (
    battle text REFERENCES trackbattle_private.battles(id) ON DELETE CASCADE,
    match text NOT NULL, voter text NOT NULL, score integer NOT NULL,
    PRIMARY KEY (battle, match, voter)
);
CREATE TABLE IF NOT EXISTS trackbattle_private.accounts (
    user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
    revision bigint NOT NULL DEFAULT 0,
    data jsonb NOT NULL DEFAULT '{}'::jsonb
);
REVOKE ALL ON ALL TABLES IN SCHEMA trackbattle_private FROM PUBLIC, anon, authenticated;
COMMIT;
