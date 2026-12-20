import assert from "node:assert/strict";
import { test } from "node:test";
import {
  captureAction,
  challenge,
  checkReview,
  initialObservation,
  pairedObservation,
} from "./chmu-native-observe.mjs";
import { scenarioSteps } from "./chmu-native-run.mjs";

const binding = {
  platform: "android",
  scenario: "decisions",
  run: "a".repeat(32),
  revision: "b".repeat(64),
  build: "c".repeat(64),
};
const step = scenarioSteps("decisions")[0];
function pair(current) {
  const ui = { ...current, observer: "native-accessibility", screen: step.screen, visible: 1 };
  const api = { ...current, observer: "local-api", state: step.api, checked: true };
  return { ui, api };
}
test("each action needs independent UI and API observations for a new challenge with no extra data", () => {
  const current = challenge(binding, 1),
    earlier = challenge(binding, 1);
  assert.notEqual(current.nonce, earlier.nonce);
  assert.equal(current.step, step.name);
  assert.ok(!("api" in current) && !("screen" in current));
  const { ui, api } = pair(current);
  assert.deepEqual(pairedObservation(current, ui, api), { ...step, sequence: 1 });
  for (const item of [
    undefined,
    api,
    pair(earlier).ui,
    { ...ui, screen: "ocw.blank" },
    { ...ui, visible: 0 },
    { ...ui, visible: 2 },
    { ...ui, label: "extra" },
    { ...ui, platform: "ios" },
    { ...ui, observer: "render-test" },
  ]) {
    assert.throws(() => pairedObservation(current, item, api));
  }
  for (const item of [
    undefined,
    ui,
    pair(earlier).api,
    { ...api, state: "unknown" },
    { ...api, checked: false },
    { ...api, step: "logout" },
    { ...api, build: binding.revision },
    { ...api, hash: "extra" },
  ]) {
    assert.throws(() => pairedObservation(current, ui, item));
  }
  for (const index of [-1, 0.1, scenarioSteps("decisions").length + 1, NaN])
    assert.throws(() => challenge(binding, index));
  assert.throws(() => challenge({ ...binding, observer: "unexpected" }, 1));
});
test("initial observation requires a real native blank login with both fields empty", () => {
  const request = challenge(binding, 0);
  const ui = {
    ...request,
    observer: "native-accessibility",
    screen: "ocw.signed-out",
    visible: 1,
    emptyFields: 2,
  };
  assert.equal(initialObservation(request, ui), "ocw.signed-out");
  for (const patch of [
    { emptyFields: 1 },
    { screen: "ocw.inbox" },
    { observer: "snapshot" },
    { step: "other" },
    { visible: 0 },
    { username: "extra" },
  ])
    assert.throws(() => initialObservation(request, { ...ui, ...patch }));
  assert.throws(() => initialObservation(challenge(binding, 1), ui));
});
test("capture permission is explicit and limited to the seven reviewed states per platform", () => {
  const seen = [];
  for (const scenario of ["startup", "identity", "decisions", "notifications"]) {
    for (const [index, step] of scenarioSteps(scenario).entries()) {
      const request = challenge({ ...binding, scenario }, index + 1);
      const action = captureAction(request);
      if (action) {
        assert.equal(step.screen, "ocw." + action);
        seen.push(action);
      }
    }
  }
  assert.deepEqual(seen.sort(), [
    "approval-review",
    "generic-alert",
    "inbox",
    "permission-denied",
    "revoked",
    "signed-out",
    "stale",
  ]);
});
test("accessibility and privacy require a separate human observation on the actual runtime and binary", () => {
  const run = { platform: "ios", runtime: "17.5", revision: binding.revision, build: binding.build };
  const review = {
    ...run,
    reviewer: "operator",
    screenReader: "VoiceOver",
    keyboard: true,
    scaling: true,
    dark: true,
    reducedMotion: true,
    safeAreas: true,
    permissionWording: true,
    traversal: true,
    lockScreen: true,
    switcher: true,
    redacted: true,
  };
  assert.doesNotThrow(() => checkReview(run, review));
  for (const key of Object.keys(review)) assert.throws(() => checkReview(run, { ...review, [key]: null }));
  assert.throws(() => checkReview(run, { ...review, screenReader: "TalkBack" }));
  assert.throws(() => checkReview(run, { ...review, note: "private" }));
});

test("native startup, decision, and notification measurements include refusal and recovery controls", () => {
  for (const [scenario, keys] of Object.entries({
    startup: ["blank-login", "focus-email", "dismiss-keyboard", "no-implicit-permission"],
    identity: ["renew", "independent-browser", "expired", "revoked", "reconnect", "account-replaced"],
    decisions: [
      "missing-connection",
      "hidden-pointer",
      "lost-before-submit",
      "answered-elsewhere",
      "response-lost",
      "scope-changed",
      "origin-changed",
      "quorum-changed",
      "duplicate",
      "membership-lost",
      "seen",
      "snooze",
      "done",
    ],
    notifications: [
      "granted",
      "denied",
      "missing-token",
      "rotated",
      "other-installation",
      "os-revoked",
      "background-tap",
      "cold-tap",
      "reinstalled",
      "signed-out-tap",
    ],
  })) {
    const required = scenarioSteps(scenario).map((s) => s.name);
    for (const key of keys) assert.ok(required.includes(key), key);
  }
});
