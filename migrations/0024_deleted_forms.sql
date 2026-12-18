-- =============================================================================
-- 0024_deleted_forms: keys that stop working never fail silently (18 Dec 2026).
--
-- A deleted form keeps its row for the 30-day grace period (purge.ts) and can be restored with the same key.
-- These two tables let /submit tell a deleted form apart from a mistyped key, and let us warn the owner when a
-- site still sends to a form they deleted.
-- =============================================================================

-- One row per deleted form that still gets submissions. Cleared when the form is deleted again or restored;
-- the purge job removes it with the form. Soft references, like the other per-form log tables.
CREATE TABLE deleted_form_hits (
  form_id          TEXT    PRIMARY KEY,                 -- forms.id
  owner_id         TEXT    NOT NULL,
  hits             INTEGER NOT NULL DEFAULT 0,          -- submissions turned away since the delete
  first_at         INTEGER NOT NULL,
  last_at          INTEGER NOT NULL,
  last_from        TEXT,                                -- origin and path of the sending page, query dropped
  emails_sent      INTEGER NOT NULL DEFAULT 0,          -- "still in use" emails for this deletion (at most 3)
  last_email_at    INTEGER,
  final_notice_at  INTEGER                              -- the "removed for good in 3 days" email
) STRICT;
CREATE INDEX idx_deleted_form_hits_owner ON deleted_form_hits(owner_id);

-- SHA-256 (hex) of the access key of every form the purge job removed for good. Lets /submit answer "this form
-- was deleted" instead of "invalid key" after the grace period. Nothing else is kept: no owner, no name.
CREATE TABLE purged_keys (
  key_hash   TEXT    PRIMARY KEY,
  purged_at  INTEGER NOT NULL
) STRICT, WITHOUT ROWID;
