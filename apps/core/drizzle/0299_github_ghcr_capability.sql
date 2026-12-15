CREATE TABLE "github_ghcr_capabilities" (
	"connection_id" uuid PRIMARY KEY NOT NULL,
	"revision" uuid DEFAULT gen_random_uuid() NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"username" varchar(39),
	"images" text[] DEFAULT ARRAY[]::text[] NOT NULL,
	"pat_ciphertext" text,
	"pat_iv" text,
	"pat_expires_at" timestamp with time zone,
	CONSTRAINT "github_ghcr_credential_complete" CHECK (("github_ghcr_capabilities"."pat_ciphertext" is null) = ("github_ghcr_capabilities"."pat_iv" is null) AND
          ("github_ghcr_capabilities"."pat_ciphertext" is null) = ("github_ghcr_capabilities"."pat_expires_at" is null)),
	CONSTRAINT "github_ghcr_enabled_configured" CHECK (not "github_ghcr_capabilities"."enabled" or ("github_ghcr_capabilities"."username" is not null and cardinality("github_ghcr_capabilities"."images") > 0 and "github_ghcr_capabilities"."pat_expires_at" is not null))
);
--> statement-breakpoint
ALTER TABLE "github_ghcr_capabilities" ADD CONSTRAINT "github_ghcr_capabilities_connection_id_integration_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."integration_connections"("id") ON DELETE cascade ON UPDATE no action;