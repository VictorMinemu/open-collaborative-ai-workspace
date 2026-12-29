// Build inputs are public. The account and the notification binding are never build settings.
export function nativeProject(variant: string, origin = "") {
  if (variant !== "sandbox" && variant !== "production") throw new Error("Unknown Tandem build");
  const synthetic = variant === "sandbox";
  // A build with no origin starts in a neutral configuration state.
  if (origin) {
    const url = new URL(origin);
    const local = origin === "https://127.0.0.1:6978";
    if (
      url.protocol !== "https:" ||
      origin !== url.origin ||
      origin.length > 512 ||
      synthetic !== local ||
      (!synthetic && /^(?:127\.|0\.|localhost\.?$|\[::1\]$)/iu.test(url.hostname))
    )
      throw Error("Unexpected workspace origin");
  }
  const identifier = synthetic ? "dev.ocw.mobile.synthetic" : "dev.ocw.mobile";
  return {
    name: synthetic ? "Tandem Test" : "Tandem",
    slug: "ocw-mobile",
    version: "0.1.0",
    platforms: ["ios", "android"],
    icon: "../desktop/resources/icon.png",
    userInterfaceStyle: "automatic",
    updates: { enabled: false },
    ios: { bundleIdentifier: identifier, supportsTablet: true },
    android: {
      package: identifier,
      allowBackup: false,
      permissions: ["android.permission.POST_NOTIFICATIONS"],
      blockedPermissions: ["android.permission.RECORD_AUDIO", "android.permission.CAMERA"],
    },
    plugins: [
      ["./plugins/with-workspace.cjs", { origin }],
      ["./plugins/with-platform-targets.cjs", { ios: "16.4", compile: 37, target: 36 }],
      ["expo-secure-store", { configureAndroidBackup: true, faceIDPermission: false }],
      [
        "expo-notifications",
        {
          defaultChannel: "ocw-inbox",
          icon: "../desktop/resources/tray/trayTemplate@2x.png",
          enableRemoteNotifications: !synthetic,
          enableBackgroundRemoteNotifications: false,
          mode: synthetic ? "development" : "production",
        },
      ],
    ],
  };
}

export default () =>
  nativeProject(process.env.EXPO_PUBLIC_OCW_VARIANT ?? "production", process.env.EXPO_PUBLIC_OCW_ORIGIN);
