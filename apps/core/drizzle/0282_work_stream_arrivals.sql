CREATE TABLE "work_stream_arrivals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"work_stream_id" uuid NOT NULL,
	"kind" varchar(40) NOT NULL,
	"origin" varchar(20) NOT NULL,
	"inbox_message_id" uuid,
	"integration_delivery_id" uuid,
	"flow_request_id" uuid,
	"question_id" uuid,
	"recipient_agent_id" uuid,
	"attempt_id" integer,
	"wants_capacity" boolean NOT NULL,
	"state" varchar(20) DEFAULT 'pending' NOT NULL,
	"reason" text,
	"arrived_at" timestamp with time zone DEFAULT now() NOT NULL,
	"settled_at" timestamp with time zone,
	CONSTRAINT "uq_work_stream_arrivals_inbox" UNIQUE("inbox_message_id"),
	CONSTRAINT "uq_work_stream_arrivals_delivery" UNIQUE("integration_delivery_id"),
	CONSTRAINT "uq_work_stream_arrivals_flow_request" UNIQUE("work_stream_id","flow_request_id")
);
--> statement-breakpoint
ALTER TABLE "work_stream_arrivals" ADD CONSTRAINT "work_stream_arrivals_work_stream_id_work_streams_id_fk" FOREIGN KEY ("work_stream_id") REFERENCES "public"."work_streams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_stream_arrivals" ADD CONSTRAINT "work_stream_arrivals_inbox_message_id_inbox_id_fk" FOREIGN KEY ("inbox_message_id") REFERENCES "public"."inbox"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_stream_arrivals" ADD CONSTRAINT "work_stream_arrivals_integration_delivery_id_integration_output_deliveries_id_fk" FOREIGN KEY ("integration_delivery_id") REFERENCES "public"."integration_output_deliveries"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_work_stream_arrivals_pending" ON "work_stream_arrivals" USING btree ("work_stream_id","arrived_at") WHERE "work_stream_arrivals"."state" = 'pending';--> statement-breakpoint
CREATE INDEX "idx_work_stream_arrivals_recipient_pending" ON "work_stream_arrivals" USING btree ("recipient_agent_id","arrived_at") WHERE "work_stream_arrivals"."state" = 'pending';