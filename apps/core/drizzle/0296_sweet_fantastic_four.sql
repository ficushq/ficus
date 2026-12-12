ALTER TABLE "work_stream_continuations" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE "work_stream_continuations" CASCADE;--> statement-breakpoint
ALTER TABLE "work_streams" DROP CONSTRAINT "work_streams_assignee_agent_id_agents_id_fk";
--> statement-breakpoint
ALTER TABLE "work_streams" DROP COLUMN "assignee_agent_id";
--> statement-breakpoint
SELECT 1 AS "ficus_work_stream_assignment_contract_v1";
