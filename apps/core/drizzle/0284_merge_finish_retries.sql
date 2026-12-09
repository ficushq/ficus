CREATE TABLE "merge_finish_retries" (
	"work_stream_id" uuid PRIMARY KEY NOT NULL,
	"flow_version" integer NOT NULL,
	"failures" integer NOT NULL,
	"next_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "merge_finish_retries" ADD CONSTRAINT "merge_finish_retries_work_stream_id_work_streams_id_fk" FOREIGN KEY ("work_stream_id") REFERENCES "public"."work_streams"("id") ON DELETE cascade ON UPDATE no action;