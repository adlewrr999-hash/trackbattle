SET search_path TO trackbattle_private;
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS last_change jsonb;
