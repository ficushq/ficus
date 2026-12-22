LOCK TABLE "known_hosts_conflicts" IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
-- The new constraint compares fingerprints (a hash of the decoded key), the old one compared key text, so the same
-- key written with and without base64 padding was two rows. Keep one per pair: a kept-box decision first, then the
-- most recently seen, then the highest id so the choice is deterministic.
WITH ranked AS (
  SELECT
    id,
    row_number() OVER (
      PARTITION BY sandbox_id, host, key_type, box_fingerprint, core_fingerprint
      ORDER BY (status = 'kept-box') DESC, last_seen_at DESC, id DESC
    ) AS pair_rank
  FROM known_hosts_conflicts
)
DELETE FROM known_hosts_conflicts AS conflict
USING ranked
WHERE conflict.id = ranked.id
  AND ranked.pair_rank > 1;
--> statement-breakpoint
ALTER TABLE "known_hosts_conflicts" DROP CONSTRAINT "known_hosts_conflicts_sandbox_id_host_key_type_box_key_core_key_unique";--> statement-breakpoint
ALTER TABLE "known_hosts_conflicts" ADD CONSTRAINT "known_hosts_conflicts_pair_unique" UNIQUE("sandbox_id","host","key_type","box_fingerprint","core_fingerprint");