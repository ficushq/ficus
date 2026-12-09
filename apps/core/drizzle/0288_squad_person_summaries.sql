CREATE TABLE "squad_person_summaries" (
	"squad_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"window" varchar(8) NOT NULL,
	"text" text NOT NULL,
	"generated_at" timestamp with time zone NOT NULL,
	"through" timestamp with time zone,
	CONSTRAINT "squad_person_summaries_squad_id_user_id_window_pk" PRIMARY KEY("squad_id","user_id","window"),
	CONSTRAINT "squad_person_summaries_window" CHECK ("squad_person_summaries"."window" IN ('24h', '7d', '30d'))
);
--> statement-breakpoint
ALTER TABLE "squad_person_summaries" ADD CONSTRAINT "squad_person_summaries_squad_id_squads_id_fk" FOREIGN KEY ("squad_id") REFERENCES "public"."squads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "squad_person_summaries" ADD CONSTRAINT "squad_person_summaries_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_recovery_decisions_user_created" ON "recovery_decisions" USING btree ("created_at") WHERE "recovery_decisions"."user_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_work_stream_review_changes_approved_by_user" ON "work_stream_review_changes" USING btree ("approved_at") WHERE "work_stream_review_changes"."approved_by_user_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_work_stream_waits_resolved_by_user" ON "work_stream_waits" USING btree ("closed_at") WHERE "work_stream_waits"."resolved_by_user_id" IS NOT NULL;