import { it } from "vitest";
import { inspect } from "./delg-schema-checks";
import {
  personalExportAttempts,
  personalExportItems,
  personalExportParts,
  personalExportReceipts,
  personalExports,
  personalExportTombstones,
} from "./schema";

it("binds one open generation to an authorized owner, request, inventory, session and cutoff", () => {
  const e = inspect(
    personalExports,
    "owner_id",
    "generation_id",
    "request_key",
    "request_digest",
    "selection_digest",
    "session_id",
    "cutoff",
    "status",
    "deadline_at",
    "expires_at",
    "archive_digest",
    "bytes",
    "published_attempt_id",
  );
  e.refs("owner_id");
  e.unique("owner_id", "session_id", "request_key");
  e.unique("id", "generation_id");
  e.index("personal_exports_open_uq", true);
  e.checks("personal_exports_term_ck", "personal_exports_ready_ck", "personal_exports_size_ck");
  const i = inspect(
    personalExportItems,
    "source_id",
    "source_kind",
    "revision_digest",
    "provenance_digest",
    "permission_digest",
    "ordinal",
  );
  i.refs("export_id,generation_id");
  i.unique("export_id", "ordinal");
  i.unique("export_id", "source_kind", "source_id");
  i.excludes("name", "url", "body", "object_key");
});
it("fences attempts and numbered single-put intents, including durable cleanup after expiry", () => {
  const a = inspect(personalExportAttempts, "attempt_no", "lease_id", "lease_until", "finished_at", "result");
  a.refs("export_id,generation_id");
  a.unique("export_id", "attempt_no");
  a.index("personal_export_attempts_live_uq", true);
  const p = inspect(personalExportParts, "part_no", "digest", "bytes", "written_at", "write_until");
  p.refs("attempt_id,export_id,generation_id");
  p.unique("attempt_id", "part_no");
  p.checks("personal_export_parts_size_ck");
  p.excludes("url", "path", "data", "object_key");
  const cleanup = inspect(
    personalExportTombstones,
    "verify_after",
    "last_checked_at",
    "absent_at",
    "retry_at",
    "failures",
  );
  cleanup.refs("part_id,attempt_id,generation_id");
  cleanup.unique("part_id");
  cleanup.index("personal_export_tombstones_retry_idx", true);
});
it("keeps a claim separate from server completion and never stores the download capability", () => {
  const r = inspect(
    personalExportReceipts,
    "owner_id",
    "generation_id",
    "inventory_digest",
    "session_id",
    "digest",
    "expires_at",
    "claimed_at",
    "started_at",
    "finished_at",
    "result",
    "revoked_at",
  );
  r.refs("export_id,generation_id,owner_id");
  r.unique("digest");
  r.index("personal_export_receipts_live_uq", true);
  r.index("personal_export_receipts_stream_uq", true);
  r.checks("personal_export_receipts_term_ck");
  r.excludes("receipt", "token", "url");
});
