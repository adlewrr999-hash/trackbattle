SET search_path TO trackbattle_private;
CREATE TABLE IF NOT EXISTS ai_analysis (
    recording text PRIMARY KEY REFERENCES music_recordings(id), fingerprint text NOT NULL,
    algorithm text NOT NULL, analyzed bigint NOT NULL, priority integer NOT NULL,
    state text NOT NULL, payload text NOT NULL
);
CREATE INDEX IF NOT EXISTS ai_review_order ON ai_analysis(priority DESC,recording);
CREATE TABLE IF NOT EXISTS ai_labels (
    recording text PRIMARY KEY REFERENCES music_recordings(id), revision integer NOT NULL,
    fingerprint text NOT NULL, decision text NOT NULL, example text NOT NULL
);
CREATE INDEX IF NOT EXISTS ai_label_state ON ai_labels(decision);
CREATE TABLE IF NOT EXISTS ai_audit (
    id text PRIMARY KEY, created bigint NOT NULL, actor text NOT NULL,
    kind text NOT NULL, item text NOT NULL, details text NOT NULL
);
CREATE INDEX IF NOT EXISTS ai_audit_time ON ai_audit(created);
CREATE TABLE IF NOT EXISTS ai_models (
    id text PRIMARY KEY, created bigint NOT NULL, artifact text NOT NULL, report text NOT NULL
);
CREATE TABLE IF NOT EXISTS ai_config (name text PRIMARY KEY, value text NOT NULL);
INSERT INTO ai_config VALUES('model','rules') ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS ai_relations (
    left_id text NOT NULL REFERENCES music_recordings(id), right_id text NOT NULL REFERENCES music_recordings(id),
    kind text NOT NULL, evidence text NOT NULL, decision text NOT NULL, PRIMARY KEY(left_id,right_id,kind)
);
CREATE INDEX IF NOT EXISTS ai_relation_right ON ai_relations(right_id);
CREATE INDEX IF NOT EXISTS ai_relation_queue ON ai_relations(decision,kind);
CREATE TABLE IF NOT EXISTS ai_label_values (
    recording text NOT NULL REFERENCES ai_labels(recording), axis text NOT NULL, label text NOT NULL,
    PRIMARY KEY(recording,axis,label)
);
CREATE TABLE IF NOT EXISTS ai_facets (
    recording text NOT NULL REFERENCES music_recordings(id), axis text NOT NULL, value text NOT NULL,
    PRIMARY KEY(recording,axis,value)
);
CREATE INDEX IF NOT EXISTS ai_facets_lookup ON ai_facets(axis,value,recording);
CREATE TABLE IF NOT EXISTS ai_proposals (
    id text PRIMARY KEY, actor text NOT NULL, left_id text NOT NULL REFERENCES music_recordings(id),
    right_id text NOT NULL REFERENCES music_recordings(id), action text NOT NULL, reason text NOT NULL,
    status text NOT NULL, created bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS ai_proposal_actor ON ai_proposals(actor,status);
