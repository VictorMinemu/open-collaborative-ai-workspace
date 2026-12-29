// ADR-0162: a release that says older versions must update. apps/desktop/update-policy.json holds
// `{ "requiredBelow": "x.y.z" }` (or null): every installed version older than x.y.z has to update. It lives in Git, so
// a pull request decides it, and it stays there for the next releases, so skipping the one that raised it changes
// nothing. package.mjs writes it at the end of the manifest electron-builder produced (`ocwRequiredBelow`), and
// check-update-manifest.mjs proves the published manifest says exactly that. electron-builder's own `releaseInfo.vendor`
// is refused by its configuration schema. Apps older than ADR-0162 ignore the key.
import { readFileSync, writeFileSync } from "node:fs";
import { UPDATE_VERSION } from "../src/main/update-channel.ts";
import { compareVersions } from "../src/main/update-check.ts";

export const MARK = "ocwRequiredBelow";

export function readRequiredBelow(file) {
  let policy;
  try {
    policy = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new Error("update-policy.json cannot be read");
  }
  const floor = policy?.requiredBelow;
  if (
    Object.keys(policy ?? {}).join() !== "requiredBelow" ||
    (floor !== null && !(typeof floor === "string" && UPDATE_VERSION.test(floor)))
  )
    throw new Error('update-policy.json must be { "requiredBelow": null } or name one version (x.y.z)');
  return floor;
}

/**
 * The mark this version's manifest carries, or null. A release cannot require a version newer than itself: nobody could
 * get it. A build that is not published (a pull request, 0.1.0) just has no mark.
 */
export function requiredMark(floor, version, { published = false } = {}) {
  if (floor === null) return null;
  if (UPDATE_VERSION.test(version) && compareVersions(floor, version) <= 0) return floor;
  if (published)
    throw new Error(`update-policy.json requires v${floor}, which is newer than this release (v${version})`);
  return null;
}

export function markManifest(file, mark) {
  if (mark === null) return;
  const text = readFileSync(file, "utf8");
  if (text.includes(MARK)) throw new Error("The update manifest is already marked");
  writeFileSync(file, `${text.endsWith("\n") ? text : `${text}\n`}${MARK}: '${mark}'\n`);
}
