ALTER TABLE "local_deployments" ADD COLUMN "last_stop_reason" varchar(32);--> statement-breakpoint
ALTER TABLE "local_deployments" ADD COLUMN "last_stop_detail" text;--> statement-breakpoint
ALTER TABLE "local_deployments" ADD COLUMN "last_exit_code" integer;--> statement-breakpoint
ALTER TABLE "local_deployments" ADD COLUMN "last_stopped_at" timestamp;--> statement-breakpoint
ALTER TABLE "local_deployments" ADD COLUMN "memory_group" varchar(16);--> statement-breakpoint
ALTER TABLE "local_deployments" ADD COLUMN "memory_group_detail" text;