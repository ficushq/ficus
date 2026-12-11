ALTER TABLE "assistant_conversations" ADD COLUMN "review_work_stream_id" uuid;--> statement-breakpoint
ALTER TABLE "assistant_conversations" ADD COLUMN "review_wait_id" uuid;--> statement-breakpoint
ALTER TABLE "assistant_conversations" ADD COLUMN "review_seen_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "assistant_conversations" ADD CONSTRAINT "assistant_conversations_review_work_stream_id_work_streams_id_fk" FOREIGN KEY ("review_work_stream_id") REFERENCES "public"."work_streams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_assistant_conversations_owner_review" ON "assistant_conversations" USING btree ("owner_user_id","review_wait_id") WHERE "assistant_conversations"."review_wait_id" IS NOT NULL;