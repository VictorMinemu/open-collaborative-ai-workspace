// ADR-0109: the electron-builder config of a Staging build. electron-builder's GitHub publisher ignores the version's
// pre-release id (app-builder-lib 26 sets `channel` from the version only for the generic provider and S3-like
// publishers), so a `x.y.z-staging.N` build would still write latest*.yml. This returns electron-builder.yml with the
// one canonical GitHub entry naming `channel: staging` (electron-builder then writes staging.yml, staging-mac.yml or
// staging-linux.yml, and app-update.yml names the channel), with the command line's overrides baked in so
// electron-builder reads a single config (a file plus `--config.*` values duplicates the publish list). Any other
// version gets null: the build passes electron-builder.yml exactly as before.
import { createRequire } from "node:module";
import { channelOfVersion } from "../src/main/update-channel.ts";

const require = createRequire(import.meta.url);
const yaml = createRequire(require.resolve("electron-updater"))("js-yaml");

const OWNER = "VictorMinemu";
const REPO = "open-collaborative-ai-workspace";

const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

function merge(base, overrides) {
  const out = { ...base };
  for (const [key, value] of Object.entries(overrides))
    out[key] = isObject(value) && isObject(base[key]) ? merge(base[key], value) : value;
  return out;
}

/** @returns {Record<string, unknown> | null} */
export function stagingBuilderConfig(configText, version, overrides = {}) {
  if (channelOfVersion(version) !== "staging") return null;
  const config = yaml.load(configText);
  const feeds = isObject(config) ? config.publish : undefined;
  const feed = Array.isArray(feeds) && feeds.length === 1 ? feeds[0] : undefined;
  if (
    !isObject(feed) ||
    feed.provider !== "github" ||
    feed.owner !== OWNER ||
    feed.repo !== REPO ||
    "channel" in feed
  )
    throw new Error("electron-builder.yml must publish to the one canonical GitHub feed");
  return merge({ ...config, publish: [{ ...feed, channel: "staging" }] }, overrides);
}
