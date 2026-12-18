-- 287: KEEP EVERY url_file_map REVISION, AND RECORD WHO CHANGED IT AND WHY.
--
-- Migration 249's guard trigger kept only the last 21 revisions of a site's url_file_map (DELETE ... rev < old_rev - 20). A bad write found later than that
-- could not be rolled back, and the three-way merge in db.js could find its base version already gone. This keeps every revision, and stamps each one with
-- the writer: the app's audited path (db.js writeUrlFileMapAudited) sets the transaction-local settings below; any other writer is recorded as unattributed.
--
-- Additive and idempotent. No existing row or value changes. The versions table grows by one row per url_file_map write (design review data already
-- lives in its own tables since 249, so these writes are infrequent).
ALTER TABLE url_file_map_versions ADD COLUMN IF NOT EXISTS replaced_by TEXT;
ALTER TABLE url_file_map_versions ADD COLUMN IF NOT EXISTS reason TEXT;

CREATE OR REPLACE FUNCTION guard_url_file_map_write() RETURNS trigger AS $$
DECLARE
  old_rev BIGINT := COALESCE((OLD.url_file_map->>'_rev')::bigint, 0);
  new_rev BIGINT := (NEW.url_file_map->>'_rev')::bigint;
  who  TEXT := NULLIF(current_setting('superrank.ufm_actor', true), '');
  why  TEXT := NULLIF(current_setting('superrank.ufm_reason', true), '');
BEGIN
  IF NEW.url_file_map IS NOT DISTINCT FROM OLD.url_file_map THEN
    RETURN NEW;
  END IF;
  IF new_rev IS NULL OR new_rev <> old_rev THEN
    RAISE EXCEPTION 'stale url_file_map write for site % (written from revision %, current revision %)', OLD.id, new_rev, old_rev
      USING ERRCODE = '40001', DETAIL = json_build_object('siteId', OLD.id, 'baseRev', new_rev, 'currentRev', old_rev)::text;
  END IF;
  INSERT INTO url_file_map_versions (site_id, rev, data, replaced_by, reason) VALUES (OLD.id, old_rev, OLD.url_file_map, who, why)
    ON CONFLICT (site_id, rev) DO UPDATE SET data = EXCLUDED.data, replaced_at = now(), replaced_by = EXCLUDED.replaced_by, reason = EXCLUDED.reason;
  NEW.url_file_map := jsonb_set(NEW.url_file_map, '{_rev}', to_jsonb(old_rev + 1), true);
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
