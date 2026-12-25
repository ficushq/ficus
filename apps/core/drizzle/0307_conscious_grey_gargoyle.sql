CREATE TABLE "integration_output_earlier_events" (
	"work_stream_id" uuid NOT NULL,
	"event_id" uuid NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone,
	CONSTRAINT "integration_output_earlier_events_work_stream_id_event_id_pk" PRIMARY KEY("work_stream_id","event_id")
);
--> statement-breakpoint
ALTER TABLE "integration_output_deliveries" ADD COLUMN "backlog" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "integration_output_earlier_events" ADD CONSTRAINT "integration_output_earlier_events_work_stream_id_work_stream_flow_runs_work_stream_id_fk" FOREIGN KEY ("work_stream_id") REFERENCES "public"."work_stream_flow_runs"("work_stream_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integration_output_earlier_events" ADD CONSTRAINT "integration_output_earlier_events_event_id_integration_output_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."integration_output_events"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "integration_output_earlier_event" ON "integration_output_earlier_events" USING btree ("event_id");