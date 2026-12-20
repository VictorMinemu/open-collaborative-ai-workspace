const { withGradleProperties, withPodfileProperties } = require("expo/config-plugins");

module.exports = function withTargets(config, { ios, compile, target }) {
  if (ios !== "16.4" || compile !== 37 || target !== 36) throw new Error("Unexpected mobile targets");
  withPodfileProperties(config, (options) => {
    options.modResults["ios.deploymentTarget"] = ios;
    return options;
  });
  return withGradleProperties(config, (options) => {
    for (const [key, value] of Object.entries({
      "android.compileSdkVersion": compile,
      "android.targetSdkVersion": target,
    })) {
      options.modResults = options.modResults.filter(
        (entry) => entry.type !== "property" || entry.key !== key,
      );
      options.modResults.push({ type: "property", key, value: String(value) });
    }
    return options;
  });
};
