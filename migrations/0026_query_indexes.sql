-- =============================================================================
-- 0026_query_indexes: two small partial indexes for lookups that read whole tables (22 Dec 2026).
-- Both hold only the few rows their query wants, so they cost almost nothing on writes.
-- =============================================================================

-- POST /upload/:token finds the pending row by its token hash (src/server/uploads/routes.ts).
CREATE INDEX idx_uploads_pending_token ON uploads(upload_token_hash) WHERE status = 'pending';

-- Account > Preferences lists the visitors who blocked an owner's autoresponses (listSuppressions, app/account.ts).
CREATE INDEX idx_autoresponder_sends_blocked ON autoresponder_sends(owner_id) WHERE reason IN ('suppressed', 'blocked');
