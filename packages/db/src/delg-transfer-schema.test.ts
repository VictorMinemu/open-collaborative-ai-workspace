import { it } from "vitest";
import { inspect } from "./delg-schema-checks";
import { transferOrigins, transferReceipts } from "./schema";

it("stores only reviewed IDs, revisions and exact commitments in a short-lived session receipt", () => {
  const r = inspect(
    transferReceipts,
    "session_id",
    "source_revision",
    "audience_digest",
    "text_digest",
    "policy_digest",
    "excerpts",
    "references",
    "commitment",
    "expires_at",
    "retain_until",
    "consumed_at",
    "cancelled_at",
    "delivery_id",
  );
  r.refs(
    "owner_id",
    "conversation_id",
    "task_id",
    "recipient_id",
    "target_agent_id",
    "destination_id",
    "message_id",
  );
  r.excludes("text", "instructions", "title", "body", "payload", "draft");
  r.unique("delivery_id");
  r.unique("message_id");
  r.checks(
    "transfer_receipts_destination_ck",
    "transfer_receipts_term_ck",
    "transfer_receipts_result_ck",
    "transfer_receipts_selection_ck",
  );
  r.index("transfer_receipts_pending_idx", true);
});
it("preserves destination taint with no receipt dependency or private source facts", () => {
  const o = inspect(transferOrigins, "delivery_id", "kind", "untrusted", "links");
  o.refs("conversation_id", "message_id");
  o.unique("message_id");
  o.unique("delivery_id");
  o.checks("transfer_origins_trust_ck", "transfer_origins_links_ck");
  o.excludes(
    "receipt_id",
    "source_id",
    "source_name",
    "source_title",
    "task_id",
    "owner_id",
    "session_id",
    "text",
    "draft",
  );
});
