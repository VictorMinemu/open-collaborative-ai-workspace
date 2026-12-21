// The desktop app's update channels (ADR-0109). `stable` is every `vX.Y.Z` GitHub release, read the way it always was
// (/releases/latest and latest*.yml). `staging` is every `vX.Y.Z-staging.N` GitHub pre-release, published by
// release-unsigned.yml from the `staging` branch with its own channel files (staging.yml, staging-mac.yml,
// staging-linux.yml). Nothing else is a version or a tag either channel accepts. No Electron imports (unit-tested, and
// read by scripts/check-update-manifest.mjs).

import { z } from "zod";

export const UpdateChannel = z.enum(["stable", "staging"]);
export type UpdateChannel = z.infer<typeof UpdateChannel>;

const NUMBER = "(?:0|[1-9]\\d{0,8})";
const CORE = `${NUMBER}\\.${NUMBER}\\.${NUMBER}`;
const STAGING = `-staging\\.${NUMBER}`;

const VERSIONS: Record<UpdateChannel, RegExp> = {
  stable: new RegExp(`^${CORE}$`),
  staging: new RegExp(`^${CORE}${STAGING}$`),
};

/** Either channel's version: the only versions an update may carry (they also name the macOS staging folder). */
export const UPDATE_VERSION = new RegExp(`^${CORE}(?:${STAGING})?$`);

/** Whether `value` is a version of `channel` (`0.7.5` for stable, `0.7.5-staging.1` for staging). */
export function isChannelVersion(value: unknown, channel: UpdateChannel): value is string {
  return typeof value === "string" && VERSIONS[channel].test(value);
}

/** The channel a version belongs to; null for anything else (a dev build's or another pre-release's version). */
export function channelOfVersion(version: string): UpdateChannel | null {
  return UpdateChannel.options.find((channel) => isChannelVersion(version, channel)) ?? null;
}

/** Whether `tag` is a release tag of `channel` (`v` + its version). */
export function isChannelTag(tag: string, channel: UpdateChannel): boolean {
  return tag.startsWith("v") && isChannelVersion(tag.slice(1), channel);
}

const PREFIX: Record<UpdateChannel, string> = { stable: "latest", staging: "staging" };
const SUFFIX: Partial<Record<NodeJS.Platform, string>> = { win32: "", darwin: "-mac", linux: "-linux" };

/**
 * The channel file electron-builder writes beside a release and electron-updater's GitHub provider reads for it (x64
 * on Linux; Windows has no platform suffix). Null on a platform without desktop releases.
 */
export function channelFile(channel: UpdateChannel, platform: NodeJS.Platform | string): string | null {
  const suffix = SUFFIX[platform as NodeJS.Platform];
  return suffix === undefined ? null : `${PREFIX[channel]}${suffix}.yml`;
}

/** The person's stored choice; without one, the channel of the build that is installed (stable for anything else). */
export function initialUpdateChannel(
  stored: UpdateChannel | undefined,
  currentVersion: string,
): UpdateChannel {
  return stored ?? (channelOfVersion(currentVersion) === "staging" ? "staging" : "stable");
}
