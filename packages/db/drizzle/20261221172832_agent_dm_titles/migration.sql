-- A personal agent's DM (its first chat) names itself like every other chat the person starts: a DM that still has
-- the untouched first-chat title waits for the titler again (`pending`), which runs after the owner's next post and
-- titles it from their first message. A DM the owner renamed (`user`) or that an earlier run already named is left alone.
UPDATE "app"."agent_chats"
   SET "title_source" = 'pending'
 WHERE "origin_kind" = 'dm' AND "title_source" = 'auto' AND "title" = 'First chat';
