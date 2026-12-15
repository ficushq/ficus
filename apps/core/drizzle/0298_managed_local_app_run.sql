ALTER TABLE "local_deployments" ADD COLUMN "managed_run_id" text;--> statement-breakpoint
ALTER TABLE "local_deployments" ADD COLUMN "managed_restart_pending" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "local_deployments" ADD COLUMN "managed_run_runtime" text;
