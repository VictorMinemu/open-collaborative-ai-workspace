// electron-builder afterPack hook (runs before signing): copy the self-contained daemon
// (dist/daemon incl. node_modules) into the app's Resources.
const { createHash } = require("node:crypto");
const { cpSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");

/**
 * ADR-0165: the name macOS shows (Finder, Dock, menu bar, notifications, privacy settings) while the bundle stays
 * `OCW.app`. One file per language of the app: macOS reads only the file of the person's language.
 */
const VISIBLE_NAME = "Tandem";
function writeVisibleName(resources) {
  const languages = readdirSync(resources).filter((name) => name.endsWith(".lproj"));
  if (!languages.includes("en.lproj")) throw new Error("The packaged app has no languages");
  for (const language of languages)
    writeFileSync(
      join(resources, language, "InfoPlist.strings"),
      `"CFBundleDisplayName" = "${VISIBLE_NAME}";\n"CFBundleName" = "${VISIBLE_NAME}";\n`,
    );
}
exports.writeVisibleName = writeVisibleName;

exports.default = async function afterPack(context) {
  const src = join(context.packager.projectDir, "dist", "daemon");
  if (!existsSync(join(src, "node_modules"))) {
    throw new Error("dist/daemon is missing; run `node scripts/build.mjs --daemon` first");
  }
  const app = `${context.packager.appInfo.productFilename}.app`;
  const resources =
    context.electronPlatformName === "darwin"
      ? join(context.appOutDir, app, "Contents", "Resources")
      : join(context.appOutDir, "resources");
  if (context.electronPlatformName === "darwin") writeVisibleName(resources);
  const { stageStandalone, packagePolicy, verifyResourceManifest, applicationDigest } = await import(
    "../dist/runtime-inputs.mjs"
  );
  // builder-util Arch enum. Never infer the target from the build machine.
  const arch = context.arch === 1 ? "x64" : context.arch === 3 ? "arm64" : undefined;
  stageStandalone({
    resources,
    archives: process.env.OCW_NODE_ARCHIVES,
    platform: context.electronPlatformName,
    arch,
  });
  const policy = packagePolicy(context.electronPlatformName, arch);
  const applied = context.packager.config.electronFuses;
  if (Object.entries(policy).some(([key, value]) => applied?.[key] !== value))
    throw new Error("Unexpected desktop package settings");
  const digest = createHash("sha256")
    .update(readFileSync(join(resources, "app.asar")))
    .digest("hex");
  writeFileSync(join(context.packager.projectDir, "dist", "package-archive.sha256"), digest, {
    flag: "wx",
    mode: 0o600,
  });
  const dest = join(resources, "daemon");
  rmSync(dest, { recursive: true, force: true });
  const dist = join(context.packager.projectDir, "dist");
  cpSync(join(dist, "daemon-stage"), dest, { recursive: true });
  verifyResourceManifest(
    dest,
    context.electronPlatformName,
    arch,
    readFileSync(join(dist, "main", "package-resources.json")),
    applicationDigest(dist),
  );
};
