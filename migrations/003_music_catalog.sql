SET search_path TO trackbattle_private;
CREATE TABLE IF NOT EXISTS music_artists (
    id text PRIMARY KEY, source text NOT NULL, data text NOT NULL, search_name text NOT NULL
);
CREATE TABLE IF NOT EXISTS music_runs (
    artist text NOT NULL, section text NOT NULL, generation text NOT NULL, cursor text NOT NULL,
    attempted bigint NOT NULL, completed bigint NOT NULL DEFAULT 0, PRIMARY KEY (artist,section)
);
CREATE TABLE IF NOT EXISTS music_recordings (
    id text PRIMARY KEY, source text NOT NULL, family text NOT NULL, data text NOT NULL, search_name text NOT NULL
);
CREATE INDEX IF NOT EXISTS music_family_idx ON music_recordings(family);
CREATE TABLE IF NOT EXISTS music_credits (
    artist text NOT NULL, section text NOT NULL, recording text NOT NULL REFERENCES music_recordings(id),
    role text NOT NULL, PRIMARY KEY(artist,section,recording)
);
CREATE TABLE IF NOT EXISTS music_releases (id text PRIMARY KEY, data text NOT NULL);
CREATE TABLE IF NOT EXISTS music_editions (
    recording text NOT NULL REFERENCES music_recordings(id), release_id text NOT NULL REFERENCES music_releases(id),
    PRIMARY KEY(recording,release_id)
);
CREATE TABLE IF NOT EXISTS music_terms (
    kind text NOT NULL, gram text NOT NULL, item text NOT NULL, PRIMARY KEY(kind,gram,item)
);
CREATE TABLE IF NOT EXISTS music_profile_links (
    artist text NOT NULL,url text NOT NULL,PRIMARY KEY(artist,url)
);
CREATE TABLE IF NOT EXISTS music_profile_checks (artist text PRIMARY KEY, aliases text NOT NULL, updated bigint NOT NULL);
CREATE INDEX IF NOT EXISTS music_profile_url_idx ON music_profile_links(url);
CREATE TABLE IF NOT EXISTS music_corrections (
    id text PRIMARY KEY, recording text NOT NULL REFERENCES music_recordings(id), author text NOT NULL,
    patch text NOT NULL, status text NOT NULL, created bigint NOT NULL, reviewed bigint
);
CREATE INDEX IF NOT EXISTS music_review_idx ON music_corrections(status,created);
CREATE TABLE IF NOT EXISTS music_search_pages (
    query text NOT NULL, cursor text NOT NULL, items text NOT NULL, following text, updated bigint NOT NULL,
    PRIMARY KEY(query,cursor)
);
CREATE INDEX IF NOT EXISTS music_terms_item_idx ON music_terms(kind,item);
CREATE INDEX IF NOT EXISTS music_corrections_track_idx ON music_corrections(recording,status);
