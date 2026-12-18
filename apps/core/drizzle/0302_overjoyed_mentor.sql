CREATE TABLE "stream_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"signing_key" text,
	"grant" text,
	"pending_grant" text,
	"conversation_id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"paper_id" uuid,
	"view" jsonb,
	"view_until" timestamp with time zone,
	"problem" text,
	"last_received" timestamp with time zone,
	"last_delivered" timestamp with time zone,
	CONSTRAINT "stream_links_user_id_unique" UNIQUE("user_id")
);
--> statement-breakpoint
CREATE TABLE "stream_turns" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"link_id" uuid NOT NULL,
	"interaction" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"phase" text NOT NULL,
	"request" text NOT NULL,
	"view" jsonb,
	"paper_id" uuid,
	"seen" boolean DEFAULT false NOT NULL,
	"agent_id" uuid,
	"answer" text,
	"due" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "stream_turns_link_id_interaction_unique" UNIQUE("link_id","interaction")
);
--> statement-breakpoint
ALTER TABLE "stream_links" ADD CONSTRAINT "stream_links_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stream_links" ADD CONSTRAINT "stream_links_paper_id_device_tokens_id_fk" FOREIGN KEY ("paper_id") REFERENCES "public"."device_tokens"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stream_turns" ADD CONSTRAINT "stream_turns_link_id_stream_links_id_fk" FOREIGN KEY ("link_id") REFERENCES "public"."stream_links"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "stream_turn_due" ON "stream_turns" USING btree ("phase","due");