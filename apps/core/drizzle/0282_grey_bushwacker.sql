CREATE TABLE "dependabot_repairs" (
	"squad_id" uuid NOT NULL,
	"repository_id" bigint NOT NULL,
	"repository" text NOT NULL,
	"pr_number" bigint NOT NULL,
	"repair_stream_id" uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"batch_stream_id" uuid NOT NULL,
	"evidence" jsonb NOT NULL,
	"evidence_fingerprint" varchar(64) NOT NULL,
	"prior_heads" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "dependabot_repairs_squad_id_repository_id_pr_number_pk" PRIMARY KEY("squad_id","repository_id","pr_number")
);
--> statement-breakpoint
ALTER TABLE "dependabot_repairs" ADD CONSTRAINT "dependabot_repairs_squad_id_squads_id_fk" FOREIGN KEY ("squad_id") REFERENCES "public"."squads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_dependabot_repair_stream" ON "dependabot_repairs" USING btree ("repair_stream_id");