import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = (file) => readFileSync(new URL("../apps/mobile/" + file, import.meta.url), "utf8");
const moduleFile = (file) => read("modules/ocw-inbox/" + file);

test("the first-party entry exposes only the two authenticated tabs and clears the protected tree on every interruption", () => {
  const app = read("App.tsx");
  for (const use of [
    "physicalScope(",
    "createIdentity(",
    "bridgeTransport(",
    "createNavigation(",
    "useSyncExternalStore(",
    "listenForInbox(",
    "AppState.addEventListener(",
    ".pause()",
    ".wake()",
    ".dispose()",
    ".reveal(",
  ])
    assert.ok(app.includes(use), use);
  for (const view of [
    "SignInScreen",
    "InboxScreen",
    "ApprovalScreen",
    "NoticeScreen",
    "NotificationSettings",
  ])
    assert.match(app, new RegExp("<" + view + "\\b"));
  assert.doesNotMatch(
    app,
    /initialRouteName|Linking\.getInitialURL|getExpoPushToken|AsyncStorage|\bconsole\./,
  );
  const signIn = read("src/sign-in.tsx");
  assert.match(signIn, /secureTextEntry/);
  assert.match(signIn, /autoComplete="off"/);
  assert.match(signIn, /signInState\(/);
  const inbox = read("src/inbox-screen.tsx");
  for (const label of ["Approvals", "Notices", "itemKey(", "onRefresh=", "Next page"])
    assert.ok(inbox.includes(label), label);
  const review = read("src/approval-screen.tsx");
  for (const label of [
    "argumentsJson",
    "scope",
    "quorumLines(",
    "Confirm approval",
    "Confirm rejection",
    "Send answer",
    "handoff(",
    "decide(",
  ])
    assert.ok(review.includes(label), label);
  const display = read("src/native-ui.tsx");
  for (const signal of [
    "minHeight: 48",
    "minWidth: 48",
    "KeyboardAvoidingView",
    "accessibilityRole",
    "sendAccessibilityEvent",
    "useColorScheme",
    "nativeInsets",
    "accessibilityLiveRegion",
  ])
    assert.ok(display.includes(signal), signal);
  assert.doesNotMatch(
    display,
    /allowFontScaling=\{false\}|numberOfLines|maximumFontSizeMultiplier|Animated\./,
  );
});
test("production sources cannot register Expo cloud tokens, consume payload routing or cache credentials", () => {
  const provider = read("src/platform.ts");
  for (const api of [
    "setAutoServerRegistrationEnabledAsync(false)",
    "getDevicePushTokenAsync(",
    "requestPermissionsAsync(",
    "getPermissionsAsync(",
    "addPushTokenListener(",
    "addNotificationResponseReceivedListener(",
    "clearLastNotificationResponse(",
    "WHEN_UNLOCKED_THIS_DEVICE_ONLY",
    "getItemAsync(",
    "deleteItemAsync(",
  ])
    assert.ok(provider.includes(api), api);
  assert.doesNotMatch(
    provider,
    /getExpoPushToken|ExpoPushToken\[|\.notification\.|actionIdentifier|\.request\.content|fixture|\.openURL|AsyncStorage|requireAuthentication: true|\bconsole\./i,
  );
  const settings = read("src/notification-settings.tsx");
  for (const copy of [
    "Get a private alert when something needs your attention. Details stay in the signed-in app.",
    "Enable notifications",
    "Keep notifications off",
    "Disable notifications",
  ])
    assert.ok(settings.includes(copy), copy);
  const config = read("plugins/with-workspace.cjs");
  for (const key of ["withInfoPlist", "withAndroidManifest", "withMainActivity", "FLAG_SECURE", "OCWOrigin"])
    assert.ok(config.includes(key), key);
  assert.doesNotMatch(config, /NSAllowsArbitraryLoads|usesCleartextTraffic.+true/);
});
test("native clients enforce the compiled HTTPS origin and opt out of redirects, shared cookies, persistent storage and backups", () => {
  const config = JSON.parse(moduleFile("expo-module.config.json"));
  assert.deepEqual(config.apple.modules, ["OCWInboxModule"]);
  assert.deepEqual(config.apple.appDelegateSubscribers, ["OCWPrivacySubscriber"]);
  assert.deepEqual(config.android.modules, ["dev.ocw.inbox.OCWInboxModule"]);
  const swift = moduleFile("ios/OCWInboxModule.swift") + moduleFile("ios/Transport.swift");
  const kotlin =
    moduleFile("android/src/main/java/dev/ocw/inbox/OCWInboxModule.kt") +
    moduleFile("android/src/main/java/dev/ocw/inbox/Transport.kt");
  for (const source of [swift, kotlin]) {
    for (const key of [
      'Name("OCWInbox")',
      '"generation"',
      '"insets"',
      '"send"',
      '"cancel"',
      '"discard"',
      '"origin"',
      '"appId"',
      '"reveal"',
      '"https"',
      "OCWOrigin",
      "/api/auth/",
      "/api/v1/",
      "no-store",
    ])
      assert.ok(source.includes(key), key);
    assert.doesNotMatch(
      source,
      /CookieManager\.getInstance|HTTPCookieStorage\.shared|URLSession\.shared|https?:\/\/|print\(|\bLog\.|Log\.d\(|NSLog|hostnameVerifier|UnsafeTrust|trustAll|Authorization.*log/i,
    );
  }
  for (const required of [
    "URLSessionConfiguration.ephemeral",
    "httpCookieStorage = nil",
    "urlCache = nil",
    "urlCredentialStorage = nil",
    "willPerformHTTPRedirection",
    "completionHandler(nil)",
    "isExcludedFromBackup",
    "completeFileProtection",
  ])
    assert.ok(swift.includes(required), required);
  for (const required of [
    "followRedirects(false)",
    "followSslRedirects(false)",
    "retryOnConnectionFailure(false)",
    "noBackupFilesDir",
    "CookieJar.NO_COOKIES",
  ])
    assert.ok(kotlin.includes(required), required);
  const privacy = moduleFile("ios/OCWPrivacySubscriber.swift");
  for (const required of [
    "applicationWillResignActive",
    "isUserInteractionEnabled",
    "removeFromSuperview",
    "applicationState == .active",
  ])
    assert.ok(privacy.includes(required), required);
});
test("ordinary sandbox builds never register with APNs, Expo or FCM and release code has no synthetic token provider", () => {
  const provider = read("src/platform.ts"),
    app = read("App.tsx");
  assert.ok(app.includes("platformNotifications(workspace.platform, workspace.environment)"));
  const token = provider.slice(provider.indexOf("async token()"), provider.indexOf("function listen("));
  assert.match(
    token,
    /if \(deployment !== "production"\) return null;[\s\S]+Notifications\.getDevicePushTokenAsync\(\)/,
  );
  assert.match(
    provider,
    /if \(deployment !== "production"\) return [^;]+;[\s\S]+Notifications\.addPushTokenListener/,
  );
  for (const src of [provider, app, read("src/bridge.ts"), read("index.ts")])
    assert.doesNotMatch(src, /OCWTestDeviceToken|OCWSyntheticDelivery|OCWNativeProbe/);
});

test("the Android transport cannot retire an occupied operation on a duplicate or malformed request", () => {
  const android = moduleFile("android/src/main/java/dev/ocw/inbox/Transport.kt");
  const send = android.slice(
    android.indexOf("fun send("),
    android.indexOf("@Synchronized private fun remove"),
  );
  assert.match(
    send,
    /if \(id <= 0 \|\| pending\.containsKey\(id\)\) return fail\(promise\)\s+var owned: Call\? = null\s+try \{/u,
  );
  assert.doesNotMatch(send, /pending\.remove\(id\)/u);
  assert.match(send, /pending\[id\] = call\s+owned = call\s+call\.enqueue/u);
  assert.match(send, /owned\?\.let \{ if \(remove\(id, it\)\) it\.cancel\(\) \}/u);
  assert.match(android, /if \(pending\[id\] !== call\) return false\s+pending\.remove\(id\)/u);
  assert.match(
    moduleFile("ios/Transport.swift"),
    /guard pending\[id\] == nil else \{ lock\.unlock\(\); fail\(promise\); return \}/u,
  );
});

test("an oversized iOS response can only cancel the task that delivered it", () => {
  const swift = moduleFile("ios/Transport.swift");
  const receive = swift
    .slice(swift.indexOf("didReceive data: Data"), swift.indexOf("didCompleteWithError"))
    .replace(/^\s*\/\/[^\n]*/gm, "");
  assert.match(receive, /pending\.first\(where: \{ \$0\.value\.task === task \}\)/u);
  assert.match(
    receive,
    /data\.count <= limit - count else \{\s+let \w+ = pending\.removeValue\(forKey: id\)\s+lock\.unlock\(\)\s+task\.cancel\(\)/u,
  );
  assert.doesNotMatch(receive, /cancel\(id\)/u);
});

test("Android prevents automatic Firebase registration before consent in both variants", async () => {
  const { default: plugin } = await import("../apps/mobile/plugins/with-workspace.cjs");
  const flags = ["firebase_messaging_auto_init_enabled", "firebase_analytics_collection_enabled"];
  const meta = (name, value) => ({ $: { "android:name": name, "android:value": value } });
  const channel = meta("com.google.firebase.messaging.default_notification_channel_id", "ocw-inbox");
  for (const origin of ["https://127.0.0.1:6978", "https://workspace.example.test"]) {
    const dirty = {
      $: { "android:allowBackup": "true" },
      "meta-data": [
        channel,
        meta("OCWOrigin", "stale"),
        ...flags.flatMap((n) => [meta(n, "true"), meta(n, "true")]),
      ],
    };
    const manifest = { application: [dirty] };
    for (let i = 0; i < 2; i++) {
      plugin.configureAndroid(manifest, origin);
      assert.equal(dirty.$["android:allowBackup"], "false");
      assert.equal(dirty.$["android:usesCleartextTraffic"], "false");
      assert.deepEqual(dirty["meta-data"], [
        channel,
        meta("OCWOrigin", origin),
        ...flags.map((n) => meta(n, "false")),
      ]);
    }
    const empty = { application: [{ $: {} }] };
    plugin.configureAndroid(empty, origin);
    assert.deepEqual(empty.application[0]["meta-data"], [
      meta("OCWOrigin", origin),
      ...flags.map((n) => meta(n, "false")),
    ]);
  }
  for (const application of [[], [{}, {}]]) assert.throws(() => plugin.configureAndroid({ application }, ""));
  assert.match(
    read("plugins/with-workspace.cjs"),
    /configureAndroid\(project\.modResults\.manifest, origin\)/u,
  );
});
