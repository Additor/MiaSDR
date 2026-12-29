ALTER TABLE "linkedin_search_queries" ADD COLUMN "claim_token" uuid;--> statement-breakpoint
ALTER TABLE "job_runs" ADD COLUMN "claim_token" uuid;--> statement-breakpoint
ALTER TABLE "grid_jobs" ADD COLUMN "claim_token" uuid;