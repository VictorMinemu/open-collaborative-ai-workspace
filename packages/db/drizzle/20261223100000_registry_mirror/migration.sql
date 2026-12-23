CREATE TABLE "app"."mcp_registry_servers" (
	"name" text PRIMARY KEY,
	"version" text,
	"title" text,
	"description" text,
	"website_url" text,
	"remote_type" text,
	"remote_url_template" text,
	"url_variables" jsonb DEFAULT '{}' NOT NULL,
	"header_inputs" jsonb DEFAULT '[]' NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"updated_at_registry" timestamp with time zone NOT NULL,
	"search_text" text,
	"signin_kind" text DEFAULT 'unknown' NOT NULL,
	"signin_checked_at" timestamp with time zone,
	"synced_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mcp_registry_servers_name_ck" CHECK (char_length("name") between 1 and 200),
	CONSTRAINT "mcp_registry_servers_version_ck" CHECK (char_length("version") between 1 and 255),
	CONSTRAINT "mcp_registry_servers_title_ck" CHECK (char_length("title") <= 200),
	CONSTRAINT "mcp_registry_servers_description_ck" CHECK (char_length("description") <= 1000),
	CONSTRAINT "mcp_registry_servers_website_url_ck" CHECK (char_length("website_url") <= 2048 and "website_url" ~ '^https?://'),
	CONSTRAINT "mcp_registry_servers_remote_type_ck" CHECK ("remote_type" in ('streamable_http', 'sse')),
	CONSTRAINT "mcp_registry_servers_remote_url_template_ck" CHECK (char_length("remote_url_template") <= 2048 and "remote_url_template" ~ '^https?://'),
	CONSTRAINT "mcp_registry_servers_url_variables_ck" CHECK (jsonb_typeof("url_variables") = 'object' and octet_length("url_variables"::text) <= 16384
        and jsonb_array_length(jsonb_path_query_array("url_variables", '$.keyvalue()')) <= 16
        and not jsonb_path_exists("url_variables", 'strict $.keyvalue() ? (!(@.key like_regex "^[A-Za-z_][A-Za-z0-9_]{0,63}$"))')
        and not jsonb_path_exists("url_variables", 'strict $.* ? (@.type() != "object")')
        and not jsonb_path_exists("url_variables", 'lax $.* ? (!exists(@.isRequired) || @.isRequired.type() != "boolean" || (exists(@.default) && @.default.type() != "string") || (exists(@.choices) && (@.choices.type() != "array" || @.choices.size() > 20 || @.choices[*].type() != "string")) || exists(@.keyvalue() ? (@.key != "choices" && @.key != "isRequired" && @.key != "default")))')),
	CONSTRAINT "mcp_registry_servers_header_inputs_ck" CHECK (jsonb_typeof("header_inputs") = 'array' and jsonb_array_length("header_inputs") <= 8
        and not jsonb_path_exists("header_inputs", 'strict $[*] ? (@.type() != "object")')
        and not jsonb_path_exists("header_inputs", 'lax $[*] ? (!exists(@.name) || !exists(@.isSecret) || @.name.type() != "string" || @.isSecret.type() != "boolean" || !(@.name like_regex "^[A-Za-z0-9-]{1,100}$") || exists(@.keyvalue() ? (@.key != "name" && @.key != "isSecret")))')),
	CONSTRAINT "mcp_registry_servers_status_ck" CHECK ("status" in ('active', 'deprecated', 'deleted')),
	CONSTRAINT "mcp_registry_servers_tombstone_ck" CHECK (case when "status" = 'deleted'
        then num_nonnulls("version", "title", "description", "website_url", "remote_type",
               "remote_url_template", "search_text", "signin_checked_at") = 0
             and "url_variables" = '{}'::jsonb and "header_inputs" = '[]'::jsonb and "signin_kind" = 'unknown'
        else num_nulls("version", "remote_type", "remote_url_template", "search_text") = 0 end),
	CONSTRAINT "mcp_registry_servers_search_text_ck" CHECK (char_length("search_text") between 1 and 600),
	CONSTRAINT "mcp_registry_servers_signin_kind_ck" CHECK ("signin_kind" in ('direct', 'company_app', 'key', 'unknown'))
);
--> statement-breakpoint
CREATE TABLE "app"."mcp_registry_sync" (
	"id" smallint PRIMARY KEY DEFAULT 1,
	"checkpoint" timestamp with time zone,
	"pending_since" timestamp with time zone,
	"pending_cursor" text,
	"last_ok_at" timestamp with time zone,
	"last_error_code" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mcp_registry_sync_singleton_ck" CHECK ("id" = 1),
	CONSTRAINT "mcp_registry_sync_pending_cursor_ck" CHECK (char_length("pending_cursor") between 1 and 512),
	CONSTRAINT "mcp_registry_sync_error_code_ck" CHECK ("last_error_code" ~ '^[a-z_]{1,40}$')
);
--> statement-breakpoint
ALTER TABLE "app"."bot_policies" ADD COLUMN "member_registry_installs" boolean DEFAULT true NOT NULL;