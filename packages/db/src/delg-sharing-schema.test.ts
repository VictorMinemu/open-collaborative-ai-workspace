import { it } from "vitest";
import { inspect } from "./delg-schema-checks";
import {
  fileShareChunks,
  fileShareDocuments,
  fileShareEdges,
  fileShareEdits,
  fileShareEpochs,
  fileShareGrants,
  fileShareItems,
  fileShareMembers,
  fileShareReviews,
  publicFileItems,
  publicFileLinks,
  publicFilePolicies,
  publicFileStreams,
  savedFileProvenance,
  savedFolders,
} from "./schema";

it("binds each folder generation and affirmative authorship to the current owner's namespace", () => {
  const folder = inspect(savedFolders, "path", "generation", "ancestors", "retired_at");
  folder.refs("owner_id");
  folder.index("saved_folders_live_uq", true);
  const history = inspect(
    savedFileProvenance,
    "version",
    "origin",
    "author_id",
    "editor_id",
    "inherited",
    "digest",
    "trusted",
    "revision",
  );
  history.refs("saved_file_id,owner_id", "author_id", "editor_id");
  history.unique("saved_file_id", "version");
  const epoch = inspect(fileShareEpochs, "revision");
  epoch.index("file_share_epochs_tenant_uq");
  const intent = inspect(fileShareEdits, "expected_version", "committed_at", "expires_at", "deleted_at");
  intent.refs("editor_id", "owner_id");
  intent.index("file_share_edits_due_idx", true);
});
it("stores approved item and audience edges with a separate expiry for every review", () => {
  const preview = inspect(
    fileShareReviews,
    "owner_id",
    "session_id",
    "selection_digest",
    "audience_digest",
    "commitment",
    "expires_at",
    "consumed_at",
    "scope",
  );
  preview.refs("owner_id");
  preview.index("file_share_reviews_pending_idx", true);
  const grant = inspect(
    fileShareGrants,
    "role",
    "revision",
    "folder_generation",
    "revoked_at",
    "subject_kind",
  );
  grant.refs("owner_id", "review_id", "person_id", "team_id", "channel_id", "folder_id,owner_id");
  grant.checks("file_share_grants_subject_ck");
  const member = inspect(fileShareMembers, "membership_digest", "removed_at");
  member.refs("grant_id", "reader_id");
  member.unique("grant_id", "reader_id");
  const item = inspect(
    fileShareItems,
    "version",
    "generation",
    "source_digest",
    "retired_at",
    "ancestry",
    "root",
  );
  item.refs(
    "grant_id,owner_id",
    "saved_file_id,owner_id",
    "memory_file_id,memory_scope_id",
    "attachment_id,conversation_id",
  );
  item.checks("file_share_items_root_ck");
  item.excludes("object_key", "private_path", "url", "content");
  const edge = inspect(fileShareEdges, "removed_at");
  edge.refs("item_id,grant_id", "grant_id,reader_id");
  edge.unique("item_id", "reader_id");
});
it("scopes search by projection and generation without widening private search rows", () => {
  const doc = inspect(fileShareDocuments, "version", "generation", "model_id", "body");
  doc.refs("item_id");
  doc.unique("item_id");
  const chunk = inspect(fileShareChunks, "model_id", "version", "generation", "embedding", "chunk_no");
  chunk.refs("document_id,item_id,version,generation");
  chunk.unique("item_id", "model_id", "chunk_no");
  chunk.index("file_share_chunks_hnsw");
});
it("keeps public links digest-only and pinned to one separately reviewed Saved set", () => {
  const p = inspect(publicFilePolicies, "revision", "enabled", "max_hours");
  p.index("public_file_policies_tenant_uq");
  const link = inspect(
    publicFileLinks,
    "owner_id",
    "review_id",
    "policy_revision",
    "expires_at",
    "revoked_at",
    "set_digest",
    "token_digest",
    "total_bytes",
  );
  link.refs("owner_id", "review_id");
  link.index("public_file_links_digest_uq");
  link.excludes("token", "bearer", "password", "url", "object_key");
  const item = inspect(publicFileItems, "version", "generation", "digest");
  item.refs("link_id,owner_id", "saved_file_id,owner_id");
  item.unique("link_id", "saved_file_id");
  const stream = inspect(publicFileStreams, "bytes", "expires_at", "ended_at");
  stream.refs("link_id");
  stream.index("public_file_streams_budget_idx");
});
