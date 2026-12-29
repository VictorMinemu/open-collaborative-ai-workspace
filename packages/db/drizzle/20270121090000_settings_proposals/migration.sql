-- ADR-0161: settings a person's own agent proposes to change. Additive: one new table, its owner policy in post-migrate.
CREATE TABLE "app"."settings_proposals" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"requested_by" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"event_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"payload" jsonb NOT NULL,
	"approval_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "settings_proposals_size_ck" CHECK (pg_column_size("payload") <= 131072)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "settings_proposals_approval_uq" ON "app"."settings_proposals" ("approval_id");--> statement-breakpoint
CREATE INDEX "settings_proposals_owner_idx" ON "app"."settings_proposals" ("organization_id","requested_by","created_at");--> statement-breakpoint
ALTER TABLE "app"."settings_proposals" ADD CONSTRAINT "settings_proposals_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;