ALTER TABLE "app"."device_enrollments" ADD COLUMN "intent" text DEFAULT 'legacy' NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."device_enrollments" ADD COLUMN "approval_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."device_enrollments" ADD COLUMN "client_id" text;--> statement-breakpoint
ALTER TABLE "app"."device_enrollments" ADD COLUMN "candidate_fingerprint" text;--> statement-breakpoint
ALTER TABLE "app"."device_enrollments" ADD COLUMN "target_device_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."device_enrollments" ADD COLUMN "expected_generation" integer;--> statement-breakpoint
ALTER TABLE "app"."device_enrollments" ADD COLUMN "current_fingerprint" text;--> statement-breakpoint
ALTER TABLE "app"."devices" ADD COLUMN "identity_state" text DEFAULT 'unbound' NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."devices" ADD COLUMN "public_key" text;--> statement-breakpoint
ALTER TABLE "app"."devices" ADD COLUMN "key_fingerprint" text;--> statement-breakpoint
ALTER TABLE "app"."devices" ADD COLUMN "key_generation" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."devices" ADD COLUMN "current_connection_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."devices" ADD COLUMN "enrollment_recovery_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."devices" ALTER COLUMN "token_hash" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."device_enrollments" ADD CONSTRAINT "device_enrollments_approval_id_key" UNIQUE("approval_id");--> statement-breakpoint
ALTER TABLE "app"."devices" ADD CONSTRAINT "devices_key_fingerprint_key" UNIQUE("key_fingerprint");--> statement-breakpoint
ALTER TABLE "app"."devices" ADD CONSTRAINT "devices_current_connection_id_key" UNIQUE("current_connection_id");--> statement-breakpoint
ALTER TABLE "app"."devices" ADD CONSTRAINT "devices_enrollment_recovery_id_key" UNIQUE("enrollment_recovery_id");--> statement-breakpoint
ALTER TABLE "app"."device_enrollments" ADD CONSTRAINT "device_enrollments_target_owner_fk" FOREIGN KEY ("organization_id","user_id","target_device_id") REFERENCES "app"."devices"("organization_id","owner_user_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."device_enrollments" ADD CONSTRAINT "device_enrollments_intent_ck" CHECK ((
      ("intent" = 'legacy' and "approval_id" is null and "client_id" is null
        and "candidate_fingerprint" is null and "target_device_id" is null
        and "expected_generation" is null and "current_fingerprint" is null)
      or
      ("approval_id" is not null and "client_id" ~ '^[A-Za-z0-9._-]{1,128}$'
        and "candidate_fingerprint" ~ '^[0-9a-f]{64}$' and isfinite("expires_at") and (
          ("intent" = 'new' and "target_device_id" is null
            and "expected_generation" is null and "current_fingerprint" is null)
          or ("intent" = 'upgrade' and "target_device_id" is not null
            and "expected_generation" = 0 and "current_fingerprint" is null)
          or ("intent" = 'replace_lost_key' and "target_device_id" is not null
            and "expected_generation" between 1 and 2147483646
            and "current_fingerprint" ~ '^[0-9a-f]{64}$' and "current_fingerprint" <> "candidate_fingerprint")
        ))
    ) is true);--> statement-breakpoint
ALTER TABLE "app"."devices" ADD CONSTRAINT "devices_identity_ck" CHECK ((
      ("identity_state" = 'unbound' and "token_hash" is not null and "key_generation" = 0
        and "public_key" is null and "key_fingerprint" is null
        and "current_connection_id" is null and "enrollment_recovery_id" is null)
      or
      ("identity_state" = 'bound' and "token_hash" is null and "key_generation" > 0
        and "public_key" ~ '^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$'
        and "key_fingerprint" = encode(sha256(decode(translate("public_key", '-_', '+/') || '=', 'base64')), 'hex'))
    ) is true);