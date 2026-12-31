-- ADR-0210: a busy folder is waited for, it never ends a session that ran before. The sessions that it had ended lately
-- come back by themselves: they wait for their computer, whose next connection starts them and decides every right again.
-- One with a message from more than two days ago stays as it is: its person may have done that work elsewhere by now.
-- Data only: no person has to press Try again. Rollback: none needed (they are ordinary parked sessions).
UPDATE "app"."work_sessions" SET "status"='host_offline', "last_error"=NULL, "offline_since"="updated_at"
  WHERE "status"='failed' AND "last_local_seq">0 AND "folder_preparation_id" IS NULL
    AND "updated_at">now()-interval '7 days'
    AND "last_error" IN ('Another session is using this folder. Your messages are kept: write again once it is free.', 'checkout_busy')
    AND NOT EXISTS (SELECT 1 FROM "app"."work_prompts" p WHERE p."organization_id"="work_sessions"."organization_id"
      AND p."work_session_id"="work_sessions"."id" AND p."status"='queued' AND p."created_at"<now()-interval '2 days');
