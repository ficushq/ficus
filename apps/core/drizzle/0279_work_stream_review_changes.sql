CREATE TABLE "work_stream_review_changes" (
	"wait_id" uuid PRIMARY KEY NOT NULL,
	"work_stream_id" uuid NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"reason" text,
	"target_source" text,
	"base_branch" text,
	"branch" text,
	"base_commit" varchar(40),
	"head_commit" varchar(40),
	"previous_head_commit" varchar(40),
	"base_source" text,
	"summary" jsonb,
	"patches" jsonb,
	"revision" integer DEFAULT 0 NOT NULL,
	"computed_at" timestamp with time zone,
	"checked_at" timestamp with time zone,
	"approved_head_commit" varchar(40),
	"approved_by_user_id" uuid,
	"approved_at" timestamp with time zone,
	"approval_superseded_at" timestamp with time zone,
	"approval_superseded_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "work_stream_review_changes" ADD CONSTRAINT "work_stream_review_changes_wait_id_work_stream_waits_id_fk" FOREIGN KEY ("wait_id") REFERENCES "public"."work_stream_waits"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_stream_review_changes" ADD CONSTRAINT "work_stream_review_changes_work_stream_id_work_streams_id_fk" FOREIGN KEY ("work_stream_id") REFERENCES "public"."work_streams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_stream_review_changes" ADD CONSTRAINT "work_stream_review_changes_approved_by_user_id_users_id_fk" FOREIGN KEY ("approved_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_work_stream_review_changes_stream" ON "work_stream_review_changes" USING btree ("work_stream_id");