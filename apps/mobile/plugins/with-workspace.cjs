function configureAndroid(manifest, origin) {
  const application = manifest.application;
  if (application?.length !== 1) throw Error("Expected one native application");
  const app = application[0];
  app.$["android:allowBackup"] = "false";
  app.$["android:usesCleartextTraffic"] = "false";
  // Firebase starts before the JS consent gate. Prevent automatic token
  // generation even when a production build supplies a Firebase project.
  const values = new Map([
    ["OCWOrigin", origin],
    ["firebase_messaging_auto_init_enabled", "false"],
    ["firebase_analytics_collection_enabled", "false"],
  ]);
  const metadata = (app["meta-data"] ?? []).filter((row) => !values.has(row.$["android:name"]));
  app["meta-data"] = [
    ...metadata,
    ...Array.from(values, ([name, value]) => ({ $: { "android:name": name, "android:value": value } })),
  ];
}

// Compile one public authority into the first-party clients. There is no editable
// server selector, cleartext exception, credential or OS trust-store change.
module.exports = function withWorkspace(config, { origin }) {
  const { withInfoPlist, withAndroidManifest, withMainActivity } = require("expo/config-plugins");
  withInfoPlist(config, (project) => {
    project.modResults.OCWOrigin = origin;
    return project;
  });
  withAndroidManifest(config, (project) => {
    configureAndroid(project.modResults.manifest, origin);
    return project;
  });
  return withMainActivity(config, (project) => {
    if (project.modResults.language !== "kt") throw Error("Review the native Activity before building");
    const flag = "window.addFlags(android.view.WindowManager.LayoutParams.FLAG_SECURE)";
    const source = project.modResults.contents;
    if (source.includes(flag)) return project;
    const pattern = /override fun onCreate\(savedInstanceState: Bundle\?\)\s*\{/g;
    if (source.match(pattern)?.length !== 1) throw Error("Missing protected Activity entry");
    project.modResults.contents = source.replace(pattern, (match) => match + "\n    " + flag);
    return project;
  });
};
module.exports.configureAndroid = configureAndroid;
