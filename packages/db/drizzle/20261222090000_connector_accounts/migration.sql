-- Phase 07.40, ADR-0115 §1 (D-01, D-05). Additive: one table for every connector account, backfilled with the same ids.
-- The three earlier tables stay and are mirrored into it by post-migrate.sql triggers until they are retired.
-- Roll forward with a corrective migration; never open, copy or re-seal a credential here.
CREATE TABLE "app"."connector_account_audiences" (
	"organization_id" uuid NOT NULL,
	"account_id" uuid,
	"kind" text,
	"target_id" uuid,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "connector_account_audiences_pkey" PRIMARY KEY("account_id","kind","target_id"),
	CONSTRAINT "connector_account_audiences_kind_ck" CHECK ("kind" in ('unit','user'))
);
--> statement-breakpoint
CREATE TABLE "app"."connector_accounts" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"server_id" uuid NOT NULL,
	"custody" text NOT NULL,
	"method" text NOT NULL,
	"audience_kind" text NOT NULL,
	"owner_user_id" uuid,
	"agent_id" uuid,
	"label" text NOT NULL,
	"label_key" text NOT NULL,
	"is_default" boolean DEFAULT false NOT NULL,
	"aad_form" smallint NOT NULL,
	"authorization_id" uuid DEFAULT uuidv7() NOT NULL,
	"status" text NOT NULL,
	"secret_id" uuid,
	"issuer" text,
	"client_id" text,
	"token_endpoint" text,
	"scopes" text[] DEFAULT '{}'::text[] NOT NULL,
	"account_label" text,
	"access_expires_at" timestamp with time zone,
	"last_error" text,
	"created_by" uuid,
	"connected_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone,
	CONSTRAINT "connector_accounts_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "connector_accounts_meeting_uq" UNIQUE("organization_id","owner_user_id","server_id","id"),
	CONSTRAINT "connector_accounts_custody_ck" CHECK ("custody" in ('member','org','bot')),
	CONSTRAINT "connector_accounts_method_ck" CHECK ("method" in ('oauth','secret','client_credentials')),
	CONSTRAINT "connector_accounts_audience_kind_ck" CHECK ("audience_kind" in ('owner','company','units','people','bot')),
	CONSTRAINT "connector_accounts_status_ck" CHECK ("status" in ('pending','connected','needs_reconnect')),
	CONSTRAINT "connector_accounts_custody_coherence_ck" CHECK (coalesce(
        ("custody" = 'member' and "audience_kind" = 'owner' and "owner_user_id" is not null
          and "agent_id" is null and "aad_form" in (1,2) and "method" in ('oauth','secret'))
        or ("custody" = 'bot' and "audience_kind" = 'bot' and "agent_id" is not null
          and "owner_user_id" is null and "aad_form" = 5 and "method" in ('oauth','secret'))
        or ("custody" = 'org' and "audience_kind" in ('company','units','people') and "owner_user_id" is null
          and "agent_id" is null and "aad_form" in (3,4) and "method" in ('oauth','client_credentials')),
        false)),
	CONSTRAINT "connector_accounts_pending_ck" CHECK ("status" <> 'pending' or "custody" = 'bot'),
	CONSTRAINT "connector_accounts_default_ck" CHECK (not "is_default" or "custody" = 'member'),
	CONSTRAINT "connector_accounts_label_ck" CHECK (char_length("label") between 1 and 60 and char_length("label_key") between 1 and 240),
	CONSTRAINT "connector_accounts_lengths_ck" CHECK (("account_label" is null or char_length("account_label") <= 200)
        and ("last_error" is null or char_length("last_error") <= 64)
        and ("client_id" is null or char_length("client_id") <= 256)
        and ("token_endpoint" is null or char_length("token_endpoint") <= 2000))
);
--> statement-breakpoint
CREATE INDEX "connector_account_audiences_target_idx" ON "app"."connector_account_audiences" ("organization_id","kind","target_id");--> statement-breakpoint
CREATE UNIQUE INDEX "connector_accounts_member_label_uq" ON "app"."connector_accounts" ("organization_id","owner_user_id","server_id","label_key") WHERE custody = 'member';--> statement-breakpoint
CREATE UNIQUE INDEX "connector_accounts_member_default_uq" ON "app"."connector_accounts" ("organization_id","owner_user_id","server_id") WHERE custody = 'member' and is_default;--> statement-breakpoint
CREATE UNIQUE INDEX "connector_accounts_org_label_uq" ON "app"."connector_accounts" ("organization_id","server_id","label_key") WHERE custody = 'org';--> statement-breakpoint
CREATE UNIQUE INDEX "connector_accounts_bot_uq" ON "app"."connector_accounts" ("organization_id","agent_id","server_id") WHERE custody = 'bot';--> statement-breakpoint
CREATE UNIQUE INDEX "connector_accounts_org_legacy_uq" ON "app"."connector_accounts" ("organization_id","server_id") WHERE aad_form = 3;--> statement-breakpoint
CREATE INDEX "connector_accounts_server_idx" ON "app"."connector_accounts" ("organization_id","server_id");--> statement-breakpoint
ALTER TABLE "app"."connector_account_audiences" ADD CONSTRAINT "connector_account_audiences_9Xw32PViWzaF_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."connector_account_audiences" ADD CONSTRAINT "connector_account_audiences_account_fk" FOREIGN KEY ("organization_id","account_id") REFERENCES "app"."connector_accounts"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."connector_accounts" ADD CONSTRAINT "connector_accounts_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."connector_accounts" ADD CONSTRAINT "connector_accounts_secret_id_secrets_id_fkey" FOREIGN KEY ("secret_id") REFERENCES "app"."secrets"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "app"."connector_accounts" ADD CONSTRAINT "connector_accounts_mcp_server_fk" FOREIGN KEY ("organization_id","server_id") REFERENCES "app"."mcp_servers"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."connector_accounts" ADD CONSTRAINT "connector_accounts_agent_fk" FOREIGN KEY ("organization_id","agent_id") REFERENCES "app"."agents"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
-- 07.40 (D-05): every account moves into one table with the SAME id, secret reference, connected_at and
-- authorization id, so every binding made before (approvals, consents, shares, watched records, meeting selections,
-- background failures) stays valid. No secret is opened, copied or re-sealed: `aad_form` names the AAD each one was
-- sealed with. Servers whose headers are rendered in the cell hold no account (R-07).
INSERT INTO app.connector_accounts (id, organization_id, server_id, custody, method, audience_kind, owner_user_id,
  label, label_key, is_default, aad_form, authorization_id, status, secret_id, issuer, client_id, scopes,
  account_label, access_expires_at, last_error, created_by, connected_at, created_at, updated_at, last_used_at)
SELECT c.id, c.organization_id, c.server_id, 'member',
  CASE WHEN s.auth_mode = 'per_member_secret' THEN 'secret' ELSE 'oauth' END, 'owner', c.user_id,
  c.label, c.label_key, c.is_default, c.aad_form, c.authorization_id, c.status, c.secret_id, c.issuer, c.client_id,
  c.scopes, c.account_label, c.access_expires_at, c.last_error, c.user_id, c.connected_at, c.connected_at,
  c.updated_at, c.last_used_at
FROM app.connector_connections c
JOIN app.mcp_servers s ON s.organization_id = c.organization_id AND s.id = c.server_id
WHERE s.auth_mode <> 'org_secret';--> statement-breakpoint
-- The organization's one account per server becomes a company account (AAD form 3, its per-server seal). Its label is
-- the provider's display name made safe for selection, else "Company" (one per server, so no clash is possible).
WITH cleaned AS (
  SELECT o.*, left(btrim(regexp_replace(o.account_label,
    U&'[[:cntrl:]\00ad\0600-\0605\061c\06dd\070f\0890\0891\08e2\180e\200b-\200f\202a-\202e\2060-\206f\feff\fff9-\fffb\+0110bd\+0110cd\+013430-\+01343f\+01bca0-\+01bca3\+01d173-\+01d17a\+0e0001\+0e0020-\+0e007f]', '', 'g')),60) AS name
  FROM app.connector_org_connections o
), labels AS (
  SELECT *, btrim(CASE WHEN char_length(name)+regexp_count(name,U&'[\+010000-\+10ffff]')>60
    THEN left(name,30) ELSE name END) AS clean_label
  FROM cleaned
), keyed AS (
  SELECT *, lower(app.unaccent('app.unaccent'::regdictionary,normalize(clean_label,NFKD))) AS clean_key
  FROM labels
), safe AS (
  SELECT *, clean_key IS NOT NULL AND clean_key NOT IN ('','default') AND char_length(clean_key)<=240 AS valid
  FROM keyed
)
INSERT INTO app.connector_accounts (id, organization_id, server_id, custody, method, audience_kind, label, label_key,
  aad_form, status, secret_id, issuer, client_id, token_endpoint, scopes, account_label, access_expires_at,
  last_error, created_by, connected_at, created_at, updated_at, last_used_at)
SELECT o.id, o.organization_id, o.server_id, 'org', o.method, 'company',
  CASE WHEN o.valid THEN o.clean_label ELSE 'Company' END, CASE WHEN o.valid THEN o.clean_key ELSE 'company' END,
  3, o.status, o.secret_id, o.issuer, o.client_id, o.token_endpoint, o.scopes, o.account_label,
  o.access_expires_at, o.last_error, o.connected_by, o.connected_at, o.connected_at, o.updated_at, o.last_used_at
FROM safe o
JOIN app.mcp_servers s ON s.organization_id = o.organization_id AND s.id = o.server_id
WHERE s.auth_mode <> 'org_secret';--> statement-breakpoint
-- A bot's fixed account becomes a bot account (AAD form 5); a pending choice stays pending.
WITH cleaned AS (
  SELECT b.*, left(btrim(regexp_replace(b.connected_as,
    U&'[[:cntrl:]\00ad\0600-\0605\061c\06dd\070f\0890\0891\08e2\180e\200b-\200f\202a-\202e\2060-\206f\feff\fff9-\fffb\+0110bd\+0110cd\+013430-\+01343f\+01bca0-\+01bca3\+01d173-\+01d17a\+0e0001\+0e0020-\+0e007f]', '', 'g')),60) AS name
  FROM app.connector_bot_connections b
), labels AS (
  SELECT *, btrim(CASE WHEN char_length(name)+regexp_count(name,U&'[\+010000-\+10ffff]')>60
    THEN left(name,30) ELSE name END) AS clean_label
  FROM cleaned
), keyed AS (
  SELECT *, lower(app.unaccent('app.unaccent'::regdictionary,normalize(clean_label,NFKD))) AS clean_key
  FROM labels
), safe AS (
  SELECT *, clean_key IS NOT NULL AND clean_key NOT IN ('','default') AND char_length(clean_key)<=240 AS valid
  FROM keyed
)
INSERT INTO app.connector_accounts (id, organization_id, server_id, custody, method, audience_kind, agent_id, label,
  label_key, aad_form, status, secret_id, issuer, client_id, scopes, account_label, access_expires_at, last_error,
  created_by, connected_at, created_at, updated_at, last_used_at)
SELECT b.id, b.organization_id, b.server_id, 'bot',
  CASE WHEN s.auth_mode = 'per_member_secret' THEN 'secret' ELSE 'oauth' END, 'bot', b.agent_id,
  CASE WHEN b.valid THEN b.clean_label ELSE 'Bot account' END, CASE WHEN b.valid THEN b.clean_key ELSE 'bot account' END,
  5, b.status, b.secret_id, b.issuer, b.client_id, b.scopes, b.connected_as, b.access_expires_at, b.last_error,
  b.connected_by, b.connected_at, b.created_at, b.updated_at, b.last_used_at
FROM safe b
JOIN app.mcp_servers s ON s.organization_id = b.organization_id AND s.id = b.server_id
WHERE s.auth_mode <> 'org_secret';--> statement-breakpoint
-- The meeting selections now point at the member's account in connector_accounts (every id above is the same).
ALTER TABLE "app"."meeting_calendars" DROP CONSTRAINT "meeting_calendars_account_fk", ADD CONSTRAINT "meeting_calendars_account_fk" FOREIGN KEY ("organization_id","owner_user_id","server_id","connection_id") REFERENCES "app"."connector_accounts"("organization_id","owner_user_id","server_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."meeting_intakes" DROP CONSTRAINT "meeting_intakes_account_fk", ADD CONSTRAINT "meeting_intakes_account_fk" FOREIGN KEY ("organization_id","owner_user_id","server_id","connection_id") REFERENCES "app"."connector_accounts"("organization_id","owner_user_id","server_id","id") ON DELETE CASCADE;