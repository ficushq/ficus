CREATE TABLE "workflow_continuation_import_holds" (
	"work_stream_id" uuid PRIMARY KEY NOT NULL,
	"reason" text NOT NULL,
	"blocked_target_keys" text[],
	"snapshot" jsonb NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "workflow_continuation_import_holds" ADD CONSTRAINT "workflow_continuation_import_holds_work_stream_id_work_streams_id_fk" FOREIGN KEY ("work_stream_id") REFERENCES "public"."work_streams"("id") ON DELETE cascade ON UPDATE no action;