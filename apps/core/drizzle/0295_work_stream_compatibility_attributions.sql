CREATE TABLE "work_stream_compatibility_attributions" (
	"work_stream_id" uuid NOT NULL,
	"phase" text NOT NULL,
	"pass_key" text NOT NULL,
	"agent_id" uuid,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "work_stream_compatibility_attributions_work_stream_id_phase_pass_key_pk" PRIMARY KEY("work_stream_id","phase","pass_key")
);
--> statement-breakpoint
ALTER TABLE "work_stream_compatibility_attributions" ADD CONSTRAINT "work_stream_compatibility_attributions_work_stream_id_work_streams_id_fk" FOREIGN KEY ("work_stream_id") REFERENCES "public"."work_streams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_stream_compatibility_attributions" ADD CONSTRAINT "work_stream_compatibility_attributions_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE set null ON UPDATE no action;