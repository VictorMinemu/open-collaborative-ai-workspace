ALTER TABLE "app"."approval_requests" ADD COLUMN "consent_message_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."approval_requests" ADD COLUMN "consent_scope" text;--> statement-breakpoint
ALTER TABLE "app"."approval_requests" ADD COLUMN "consent_digest" text;--> statement-breakpoint
CREATE UNIQUE INDEX "approval_requests_consent_uq" ON "app"."approval_requests" ("organization_id","consent_message_id","kind","consent_digest") WHERE consent_message_id is not null;--> statement-breakpoint
ALTER TABLE "app"."approval_requests" ADD CONSTRAINT "approval_requests_consent_ck" CHECK (("consent_message_id" is null) = ("consent_scope" is null) and ("consent_message_id" is null) = ("consent_digest" is null) and ("consent_scope" is null or "consent_scope" in ('once','ongoing','answer')));