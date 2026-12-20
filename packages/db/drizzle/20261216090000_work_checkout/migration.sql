ALTER TABLE "app"."work_sessions" ADD COLUMN "checkout_admission" jsonb;--> statement-breakpoint
ALTER TABLE "app"."work_sessions" ADD COLUMN "checkout_conflict" jsonb;--> statement-breakpoint
ALTER TABLE "app"."work_sessions" ADD CONSTRAINT "work_sessions_checkout_admission_ck" CHECK (("checkout_admission" is null
        or "checkout_admission" in ('{"kind":"unborn"}'::jsonb, '{"kind":"non_git"}'::jsonb)
        or (jsonb_typeof("checkout_admission"->'baseSha') = 'string'
          and "checkout_admission"->>'baseSha' ~ '^([0-9a-f]{40}|[0-9a-f]{64})$'
          and "checkout_admission" = jsonb_build_object('kind','commit','baseSha',"checkout_admission"->>'baseSha'))
        ) is true);--> statement-breakpoint
ALTER TABLE "app"."work_sessions" ADD CONSTRAINT "work_sessions_checkout_conflict_ck" CHECK (("checkout_conflict" is null
        or ("checkout_conflict"->>'startCommandId' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
          and "checkout_conflict"->'choices' in ('["retry","cancel"]'::jsonb, '["copy","retry","cancel"]'::jsonb)
          and "checkout_conflict" = jsonb_build_object('startCommandId',"checkout_conflict"->>'startCommandId',
            'choices',"checkout_conflict"->'choices'))
        ) is true);
--> statement-breakpoint
-- Session evidence is write-once even for overlapping application transactions.
-- A recovery decision is mutable but may refer only to this session's failed start.
CREATE FUNCTION app.guard_work_checkout() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.checkout_admission IS NOT NULL
     AND OLD.checkout_admission IS DISTINCT FROM NEW.checkout_admission THEN
    RAISE EXCEPTION 'Checkout admission is immutable' USING ERRCODE = '23514';
  END IF;
  IF NEW.checkout_conflict IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM app.device_commands c
    WHERE c.id = (NEW.checkout_conflict->>'startCommandId')::uuid
      AND c.organization_id = NEW.organization_id AND c.device_id = NEW.device_id
      AND c.work_session_id = NEW.id AND c.kind = 'session.start' AND c.status = 'failed'
  ) THEN
    RAISE EXCEPTION 'Checkout conflict requires a failed start' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.guard_work_checkout() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER work_sessions_checkout_guard AFTER INSERT OR UPDATE OF checkout_admission, checkout_conflict, organization_id, device_id, id
ON app.work_sessions FOR EACH ROW EXECUTE FUNCTION app.guard_work_checkout();
