CREATE TABLE "workflow_continuations" (
	"work_stream_id" uuid NOT NULL,
	"target_key" text NOT NULL,
	"generation" integer DEFAULT 1 NOT NULL,
	"cycle_started_at" timestamp DEFAULT now() NOT NULL,
	"progress_execution_id" uuid,
	"status" varchar(20) DEFAULT 'idle' NOT NULL,
	"trigger_execution_id" uuid,
	"normal_attempt_count" integer DEFAULT 0 NOT NULL,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"delivery_attempt_count" integer DEFAULT 0 NOT NULL,
	"client_id" text,
	"next_attempt_at" timestamp,
	"claimed_at" timestamp,
	"claim_token" uuid,
	"delivery_prompt" text,
	"delivery_message_id" uuid,
	"delivery_execution_id" uuid,
	"last_delivered_at" timestamp,
	"last_error" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "workflow_continuations_work_stream_id_target_key_pk" PRIMARY KEY("work_stream_id","target_key"),
	CONSTRAINT "workflow_continuation_target_key" CHECK ("workflow_continuations"."target_key" ~ '^(attempt:[1-9][0-9]*|delivery:[1-9][0-9]*:(0|[1-9][0-9]*))$')
);
--> statement-breakpoint
ALTER TABLE "workflow_continuations" ADD CONSTRAINT "workflow_continuations_work_stream_id_work_streams_id_fk" FOREIGN KEY ("work_stream_id") REFERENCES "public"."work_streams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_continuations" ADD CONSTRAINT "workflow_continuations_trigger_execution_id_executions_id_fk" FOREIGN KEY ("trigger_execution_id") REFERENCES "public"."executions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_continuations" ADD CONSTRAINT "workflow_continuations_delivery_message_id_messages_id_fk" FOREIGN KEY ("delivery_message_id") REFERENCES "public"."messages"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_continuations" ADD CONSTRAINT "workflow_continuations_delivery_execution_id_executions_id_fk" FOREIGN KEY ("delivery_execution_id") REFERENCES "public"."executions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_workflow_continuations_due" ON "workflow_continuations" USING btree ("status","next_attempt_at");