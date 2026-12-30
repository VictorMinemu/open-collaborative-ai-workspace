-- ADR-0194: a whole service fits in one API connection: a definition may hold 256 KiB instead of 64 KiB, in the drafts and
-- in the immutable versions. Only two checks change; every stored row already meets them.
-- Rollback (as ocw_migrator): restore both checks with 65536 after deleting the larger rows; and delete this migration's row.
ALTER TABLE "app"."api_connector_drafts" DROP CONSTRAINT "api_connector_drafts_size_ck", ADD CONSTRAINT "api_connector_drafts_size_ck" CHECK (octet_length("payload"::text)<=262144);--> statement-breakpoint
ALTER TABLE "app"."api_connector_versions" DROP CONSTRAINT "api_connector_versions_definition_ck", ADD CONSTRAINT "api_connector_versions_definition_ck" CHECK (octet_length("definition"::text)<=262144);