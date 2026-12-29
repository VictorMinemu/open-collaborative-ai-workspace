-- ADR-0168: a permission written because its owner shared the server ends with that reason. Additive: every earlier
-- permission is the owner's own.
ALTER TABLE "app"."work_host_grants" ADD COLUMN "source" text DEFAULT 'owner' NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."work_host_grants" ADD CONSTRAINT "host_grant_source_ck" CHECK (source in ('owner','shared_server'));
