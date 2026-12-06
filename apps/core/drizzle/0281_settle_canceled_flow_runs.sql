-- Canceling a work stream now settles its flow in the same transaction (cancelWorkflowRun in
-- packages/shared/src/workflow-runtime.ts): running attempts become canceled, open parallel joins close,
-- queued starts are dropped and activeAttemptId clears, with one version bump. Streams canceled before
-- that change still store running attempts, so readers of flow state treat them as live work. This
-- applies the same settlement once to every activated flow run whose stream is already canceled and
-- still holds live state. Completed attempts, return obligations, the run status and the definition are
-- unchanged, so a later reopen starts its new pass exactly as it would after a fresh cancel. Rows with
-- nothing live are not touched, and a second run finds nothing. Rollback is safe: the previous release
-- reads canceled attempts and empty pendingStarts already (reopen writes the same shape).
UPDATE "work_stream_flow_runs" AS "run"
SET
  "state" = jsonb_set(
    jsonb_set(
      jsonb_set(
        jsonb_set(
          "run"."state",
          '{attempts}',
          COALESCE(
            (
              SELECT jsonb_agg(
                CASE
                  WHEN "attempt"->>'status' = 'running' THEN jsonb_set("attempt", '{status}', '"canceled"'::jsonb)
                  ELSE "attempt"
                END
                ORDER BY "position"
              )
              FROM jsonb_array_elements("run"."state"->'attempts') WITH ORDINALITY AS "a"("attempt", "position")
            ),
            '[]'::jsonb
          )
        ),
        '{pendingStarts}',
        '[]'::jsonb
      ),
      '{activeAttemptId}',
      'null'::jsonb
    ),
    '{version}',
    to_jsonb(("run"."state"->>'version')::integer + 1)
  ) || CASE
    WHEN jsonb_typeof("run"."state"->'joins') = 'array' THEN jsonb_build_object(
      'joins',
      COALESCE(
        (
          SELECT jsonb_agg(
            CASE
              WHEN "j"."join"->>'status' = 'open' THEN jsonb_set("j"."join", '{status}', '"canceled"'::jsonb)
              ELSE "j"."join"
            END
            ORDER BY "j"."position"
          )
          FROM jsonb_array_elements("run"."state"->'joins') WITH ORDINALITY AS "j"("join", "position")
        ),
        '[]'::jsonb
      )
    )
    ELSE '{}'::jsonb
  END,
  "version" = ("run"."state"->>'version')::integer + 1,
  "updated_at" = now()
FROM "work_streams" AS "stream"
WHERE "stream"."id" = "run"."work_stream_id"
  AND "stream"."status" = 'canceled'
  AND "run"."activated"
  AND (
    EXISTS (
      SELECT 1 FROM jsonb_array_elements("run"."state"->'attempts') AS "attempt"
      WHERE "attempt"->>'status' = 'running'
    )
    OR (
      jsonb_typeof("run"."state"->'pendingStarts') = 'array'
      AND jsonb_array_length("run"."state"->'pendingStarts') > 0
    )
    OR jsonb_typeof("run"."state"->'activeAttemptId') = 'number'
    OR (
      jsonb_typeof("run"."state"->'joins') = 'array'
      AND EXISTS (
        SELECT 1 FROM jsonb_array_elements("run"."state"->'joins') AS "join"
        WHERE "join"->>'status' = 'open'
      )
    )
  );
