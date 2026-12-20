import { it } from "vitest";
import { inspect } from "./delg-schema-checks";
import {
  adaptiveActivations,
  adaptiveClaims,
  adaptiveDecisions,
  adaptiveEffects,
  adaptiveFamilies,
  adaptiveFeedback,
  adaptiveHolds,
  adaptivePredictions,
  adaptiveReleases,
  adaptiveReviewers,
  adaptiveReviews,
  adaptiveRules,
} from "./schema";

it("keeps one veto lineage across revisions and rolls evidence on every narrow identity change", () => {
  const f = inspect(adaptiveFamilies, "requester_id", "agent_id", "operation", "epoch");
  f.refs("requester_id", "agent_id");
  f.unique("requester_id", "agent_id", "operation");
  const r = inspect(
    adaptiveRules,
    "version",
    "revision",
    "installation_id",
    "endpoint_digest",
    "schema_digest",
    "account_digest",
    "authority_digest",
    "reviewer_digest",
    "audience_digest",
    "destination_digest",
    "operation_digest",
    "partition_digest",
    "risk_version",
    "record_id",
    "enrolled_at",
    "ended_at",
    "owner_session_id",
  );
  r.refs("family_id,requester_id,agent_id", "installation_id", "enrolled_by");
  r.unique("family_id", "version");
  r.index("adaptive_rules_current_uq", true);
  const people = inspect(adaptiveReviewers, "reviewer_id", "position");
  people.refs("rule_id", "reviewer_id");
  people.unique("rule_id", "reviewer_id");
  people.unique("rule_id", "position");
});
it("accounts for each review, exclusion and outcome once with indexed complete evidence", () => {
  const p = inspect(
    adaptivePredictions,
    "partition_digest",
    "action_digest",
    "mode",
    "reason",
    "eligible",
    "event_id",
  );
  p.refs("event_id", "approval_id", "rule_id");
  p.unique("approval_id");
  p.unique("retired_review_digest");
  p.checks("adaptive_predictions_review_ck");
  p.index("adaptive_predictions_window_idx");
  const d = inspect(adaptiveDecisions, "reviewer_id", "decision_ms", "action_digest", "outcome");
  d.unique("prediction_id");
  d.refs("rule_id,reviewer_id", "prediction_id,rule_id");
  const e = inspect(adaptiveEffects, "event_id", "action_digest", "result", "execution_id");
  e.unique("prediction_id");
  e.unique("execution_id");
  const feedback = inspect(adaptiveFeedback, "kind", "owner_id");
  feedback.unique("prediction_id", "kind");
  const h = inspect(adaptiveHolds, "reason", "epoch", "family_id", "source_digest");
  h.unique("family_id", "source_digest");
  const release = inspect(adaptiveReleases, "acknowledged_by");
  release.refs("hold_id", "activation_id");
  release.unique("hold_id");
});
it("binds a single activation to one preview and leases at most one outstanding claim", () => {
  const preview = inspect(
    adaptiveReviews,
    "evidence_digest",
    "commitment",
    "session_id",
    "expires_at",
    "consumed_at",
    "epoch",
  );
  preview.refs("rule_id", "admin_id");
  const a = inspect(adaptiveActivations, "expires_at", "ended_at", "epoch", "approved_by");
  a.unique("review_id");
  a.index("adaptive_activations_live_uq", true);
  a.checks("adaptive_activations_term_ck");
  const c = inspect(
    adaptiveClaims,
    "activation_id",
    "event_id",
    "started_at",
    "expires_at",
    "settled_at",
    "result",
  );
  c.refs("activation_id", "prediction_id", "family_id");
  c.unique("prediction_id");
  c.index("adaptive_claims_open_uq", true);
  c.index("adaptive_claims_due_idx", true);
  c.index("adaptive_claims_rate_idx");
  c.checks("adaptive_claims_term_ck", "adaptive_claims_terminal_ck");
});
