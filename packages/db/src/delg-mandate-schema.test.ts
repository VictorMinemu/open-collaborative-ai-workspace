import { it } from "vitest";
import { inspect } from "./delg-schema-checks";
import { delegatedActions, delegatedMandates, delegatedTargets, delegatedTurns } from "./schema";

it("binds a named human, acting bot, immutable authority and exact scope", () => {
  const m = inspect(
    delegatedMandates,
    "session_id",
    "authority_digest",
    "revision",
    "policy_revision",
    "fields",
    "expires_at",
    "confirmed_at",
    "ended_at",
  );
  m.refs("requester_id", "agent_id", "unit_id", "target_id", "confirmed_by");
  m.checks("delegated_mandates_scope_ck", "delegated_mandates_term_ck", "delegated_mandates_state_ck");
  m.unique("id", "requester_id", "agent_id");
  m.index("delegated_mandates_actor_idx");
  const t = inspect(delegatedTurns, "session_id", "message_id", "conversation_id", "event_id");
  t.unique("event_id");
  t.refs("requester_id", "agent_id", "event_id", "conversation_id", "message_id");
});
it("reserves a different identity and permits one terminal mutation per event and approval", () => {
  const reserved = inspect(delegatedTargets, "username", "id", "expires_at", "released_at");
  reserved.index("delegated_targets_username_uq", true);
  const a = inspect(
    delegatedActions,
    "session_id",
    "target_revision",
    "mandate_revision",
    "input_digest",
    "before_digest",
    "authority_digest",
    "review",
    "expires_at",
    "result",
    "settled_at",
  );
  a.refs(
    "mandate_id,requester_id,agent_id",
    "event_id",
    "approval_id",
    "conversation_id",
    "target_id",
    "reserved_id",
    "decided_by",
  );
  a.unique("event_id");
  a.unique("approval_id");
  a.checks("delegated_actions_target_ck", "delegated_actions_deadline_ck", "delegated_actions_terminal_ck");
  a.index("delegated_actions_rate_idx");
});
