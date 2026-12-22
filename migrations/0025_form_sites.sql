-- =============================================================================
-- 0025_form_sites: which websites a form is used on (20 Dec 2026).
--
-- One row per form and host, kept after the submissions themselves expire. Only the host name is stored: no page,
-- no visitor data. src/server/formSites.ts writes it and caps the rows per form, because the Origin and Referer
-- headers are whatever the sender says.
-- =============================================================================

CREATE TABLE form_sites (
  form_id           TEXT    NOT NULL,                   -- forms.id (soft reference, like the other per-form log tables)
  host              TEXT    NOT NULL,                   -- lower-case host name, no port
  owner_id          TEXT    NOT NULL,
  messages          INTEGER NOT NULL DEFAULT 0,         -- accepted submissions, spam left out
  turned_away       INTEGER NOT NULL DEFAULT 0,         -- refused before they were stored
  first_at          INTEGER NOT NULL,
  last_at           INTEGER NOT NULL,                   -- last message or refusal
  last_message_at   INTEGER,
  last_refusal      TEXT,                               -- 'domain' | 'paused' | 'captcha' (app-validated)
  last_refusal_at   INTEGER,
  reviewed_at       INTEGER,                            -- the owner pressed "It's mine" or "Ignore"
  PRIMARY KEY (form_id, host)
) STRICT, WITHOUT ROWID;
CREATE INDEX idx_form_sites_owner ON form_sites(owner_id);

-- Fill it from the submissions still stored. site_url is an Origin or Referer header: take what is between
-- "://" and the next "/", then drop the port. Anything that isn't a plain host name is skipped.
INSERT INTO form_sites (form_id, host, owner_id, messages, first_at, last_at, last_message_at, reviewed_at)
WITH a AS (
  SELECT form_id, owner_id, created_at, lower(substr(site_url, instr(site_url, '://') + 3)) || '/' AS rest
    FROM submissions
   WHERE is_spam = 0 AND (site_url LIKE 'https://%' OR site_url LIKE 'http://%')
), b AS (
  SELECT form_id, owner_id, created_at, substr(rest, 1, instr(rest, '/') - 1) || ':' AS hostport FROM a
), c AS (
  SELECT form_id, owner_id, created_at, substr(hostport, 1, instr(hostport, ':') - 1) AS host FROM b
)
-- Sites from before this table count as known, so nobody opens the dashboard to a list of "new" ones.
SELECT form_id, host, owner_id, COUNT(*), MIN(created_at), MAX(created_at), MAX(created_at), MAX(created_at)
  FROM c
 WHERE host <> '' AND length(host) <= 253 AND host NOT GLOB '*[^a-z0-9._-]*'
 GROUP BY form_id, host;
