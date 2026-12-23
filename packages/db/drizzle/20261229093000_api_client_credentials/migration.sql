ALTER TABLE "app"."connector_accounts" DROP CONSTRAINT "connector_accounts_custody_coherence_ck", ADD CONSTRAINT "connector_accounts_custody_coherence_ck" CHECK (coalesce(
        ("custody" = 'member' and "audience_kind" = 'owner' and "owner_user_id" is not null
          and "agent_id" is null and ("method" = 'provider'
            or ("aad_form" in (1,2) and "method" in ('oauth','secret'))
            or ("aad_form" = 2 and "method" = 'client_credentials' and "api_version_id" is not null)))
        or ("custody" = 'bot' and "audience_kind" = 'bot' and "agent_id" is not null
          and "owner_user_id" is null and ("method" = 'provider'
            or ("aad_form" = 5 and "method" in ('oauth','secret'))
            or ("aad_form" = 5 and "method" = 'client_credentials' and "api_version_id" is not null)))
        or ("custody" = 'org' and "audience_kind" in ('company','units','people') and "owner_user_id" is null
          and "agent_id" is null and (
            "method" = 'provider' or ("aad_form" in (3,4) and "method" in ('oauth','client_credentials'))
            or ("aad_form" = 4 and "method" = 'secret'))),
        false));