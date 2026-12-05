-- Per-installation key for server-issued account and PKCE cookies, shared across workers.
CREATE TABLE IF NOT EXISTS trackbattle_private.auth_signing_key (
    singleton boolean PRIMARY KEY CHECK (singleton),
    secret bytea NOT NULL
);
REVOKE ALL ON trackbattle_private.auth_signing_key FROM PUBLIC, anon, authenticated;
