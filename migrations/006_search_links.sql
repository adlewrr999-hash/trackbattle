SET search_path TO trackbattle_private;
CREATE TABLE IF NOT EXISTS music_version_links (
    recording text NOT NULL REFERENCES music_recordings(id),
    target text NOT NULL,
    kind text NOT NULL,
    PRIMARY KEY (recording,target,kind)
);
CREATE INDEX IF NOT EXISTS music_version_links_target_idx ON music_version_links(target);
