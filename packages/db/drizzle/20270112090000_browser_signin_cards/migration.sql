-- ADR-0152: sign-in cards that ask what the page asks, and browser state that lasts.
-- A sign-in request keeps the page's current step and a sealed draft; a page being signed in to has a placeholder session
-- (`pending`) that makes it its requester's alone; a session remembers the identity provider hosts it covers; a saved
-- sign-in may be used by a bot's browser in its owner's own turns only once they signed in with it there
-- (`auto_agent_ids`).

-- Cards from before this version wait for the live view and are at most 15 minutes old: those past their time end here, so
-- the live-only index below never meets one the sweep had not reached.
UPDATE "app"."browser_signin_requests" SET "status" = 'expired', "decided_at" = now() WHERE "status" IN ('waiting', 'signing_in') AND "expires_at" <= now();--> statement-breakpoint
ALTER TABLE "app"."browser_sessions" DROP CONSTRAINT "browser_sessions_owner_site_uq";--> statement-breakpoint
ALTER TABLE "app"."browser_signin_requests" DROP CONSTRAINT "browser_signin_requests_event_uq";--> statement-breakpoint
ALTER TABLE "app"."browser_contexts" ADD COLUMN "asked_host" text;--> statement-breakpoint
ALTER TABLE "app"."browser_sessions" ADD COLUMN "pending" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."browser_sessions" ADD COLUMN "linked_hosts" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."browser_sessions" ADD COLUMN "state_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."browser_signin_requests" ADD COLUMN "step" jsonb;--> statement-breakpoint
ALTER TABLE "app"."browser_signin_requests" ADD COLUMN "step_no" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."browser_signin_requests" ADD COLUMN "origin" text;--> statement-breakpoint
ALTER TABLE "app"."browser_signin_requests" ADD COLUMN "filled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."browser_signin_requests" ADD COLUMN "claimed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."browser_signin_requests" ADD COLUMN "attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."browser_signin_requests" ADD COLUMN "save" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."browser_signin_requests" ADD COLUMN "draft_secret_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."browser_signin_requests" ADD COLUMN "typed_hosts" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."signin_profiles" ADD COLUMN "auto_agent_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."signin_profiles" ADD COLUMN "last_used_at" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "browser_sessions_owner_site_uq" ON "app"."browser_sessions" ("organization_id","user_id","agent_id","site_key") WHERE not pending;--> statement-breakpoint
CREATE UNIQUE INDEX "browser_signin_requests_live_uq" ON "app"."browser_signin_requests" ("organization_id","event_id","context_id") WHERE status in ('waiting','signing_in');--> statement-breakpoint
CREATE INDEX "browser_signin_requests_card_idx" ON "app"."browser_signin_requests" ("organization_id","card_message_id");--> statement-breakpoint
CREATE INDEX "browser_signin_requests_draft_idx" ON "app"."browser_signin_requests" ("organization_id","draft_secret_id") WHERE draft_secret_id is not null;--> statement-breakpoint
ALTER TABLE "app"."browser_signin_requests" ADD CONSTRAINT "browser_signin_requests_draft_fk" FOREIGN KEY ("organization_id","draft_secret_id") REFERENCES "app"."secrets"("organization_id","id") ON DELETE SET NULL ("draft_secret_id");--> statement-breakpoint
ALTER TABLE "app"."browser_contexts" ADD CONSTRAINT "browser_contexts_asked_host_check" CHECK ("asked_host" = lower("asked_host") and char_length("asked_host") between 1 and 260
      and position('/' in "asked_host") = 0 and position('@' in "asked_host") = 0);--> statement-breakpoint
ALTER TABLE "app"."browser_sessions" ADD CONSTRAINT "browser_sessions_linked_hosts_check" CHECK (cardinality("linked_hosts") <= 3);--> statement-breakpoint
ALTER TABLE "app"."browser_signin_requests" ADD CONSTRAINT "browser_signin_requests_origin_check" CHECK ("origin" is null or "origin" ~ '^https://[^/@?#[:space:]]+$');--> statement-breakpoint
ALTER TABLE "app"."browser_signin_requests" ADD CONSTRAINT "browser_signin_requests_typed_hosts_check" CHECK (cardinality("typed_hosts") <= 6);