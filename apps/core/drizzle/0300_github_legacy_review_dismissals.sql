-- GitHub review dismissals are now their own feedback category (projection 'dismissal'): capture reads
-- GitHub's dismissal record, records push-caused stale dismissals as informational and attributes a
-- person's dismissal to whoever made it. Before that, a `pull_request_review` `dismissed` delivery was
-- captured as the dismissed review itself (its author and old text, action 'dismissed') and held as
-- 'unknown_editor'. Those held rows carry only the old review text, never who dismissed it or why
-- (the webhook has neither), so releasing one would deliver a stale review as if it were current.
-- This records every such pending row once as history ('historical', 'retained', reason
-- 'legacy_dismissal'): it leaves the held queue and can never be released or delivered. Its decision
-- version is bumped so a selection already shown to a moderator cannot act on it. Each row gets a
-- content-free audit event naming the revision. Rows already decided, obsolete or captured with the
-- new projection are untouched, so a second run finds nothing. Rollback is safe: the previous release
-- reads historical rows as settled history.
WITH "legacy" AS (
  UPDATE "github_feedback_revisions" AS "revision"
  SET
    "decision" = 'historical',
    "release_state" = 'retained',
    "reason" = 'legacy_dismissal',
    "decision_version" = "revision"."decision_version" + 1,
    "lease_token" = NULL,
    "lease_expires_at" = NULL,
    "next_attempt_at" = NULL,
    "updated_at" = now()
  FROM "github_feedback_objects" AS "object"
  WHERE "object"."id" = "revision"."object_id"
    AND "object"."object_kind" = 'review'
    AND "revision"."decision" = 'pending'
    AND "revision"."release_state" <> 'obsolete'
    AND "revision"."envelope" -> 'data' ->> 'action' = 'dismissed'
    AND "revision"."envelope" -> 'data' ->> 'projection' IS DISTINCT FROM 'dismissal'
  RETURNING "revision"."id", "revision"."squad_id"
)
INSERT INTO "integration_audit_events" (
  "squad_id", "actor_key", "target_kind", "target_id", "action", "outcome", "code", "record_count"
)
SELECT
  "legacy"."squad_id",
  'migration:0300_github_legacy_review_dismissals',
  'github_feedback_revision',
  "legacy"."id"::text,
  'github.feedback.reclassify',
  'succeeded',
  'legacy_dismissal',
  1
FROM "legacy";
