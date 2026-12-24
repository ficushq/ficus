ALTER TABLE "inference_usage" ADD COLUMN "cache_write_1h_tokens" bigint;--> statement-breakpoint
ALTER TABLE "inference_usage_daily" ADD COLUMN "cache_write_1h_tokens" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "inference_usage_daily" ADD COLUMN "cache_write_split_tokens" bigint DEFAULT 0 NOT NULL;