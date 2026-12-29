import { useEffect, useState, useSyncExternalStore } from "react";
import { AppState, Linking, Platform } from "react-native";
import { ApprovalScreen } from "./src/approval-screen";
import { bridgeTransport, physicalScope } from "./src/bridge";
import { createIdentity } from "./src/identity";
import { InboxScreen } from "./src/inbox-screen";
import { Action, Copy, Page } from "./src/native-ui";
import { createNavigation } from "./src/navigation";
import { NoticeScreen } from "./src/notice-screen";
import { NotificationConsent } from "./src/notification-consent";
import { NotificationSettings } from "./src/notification-settings";
import { appVisibility, listenForInbox } from "./src/notification-tap";
import { native, platformNotifications, privateStorage, taps } from "./src/platform";
import { SecureInstallation } from "./src/secure-installation";
import { SignInScreen } from "./src/sign-in";
import type { Workspace } from "./src/startup";

const scope = physicalScope(
  Platform.OS,
  process.env.EXPO_PUBLIC_OCW_VARIANT ?? "production",
  process.env.EXPO_PUBLIC_OCW_ORIGIN,
  native,
);
const foreground = () => AppState.currentState === "active";

function sessions(workspace: Workspace) {
  const identity = createIdentity(workspace, bridgeTransport(workspace, native));
  const storage = new SecureInstallation(workspace, privateStorage, identity.retire);
  const platform = platformNotifications(workspace.platform, workspace.environment);
  const consent = new NotificationConsent(workspace, platform.device, storage);
  const nav = createNavigation(workspace, identity, consent, (url) => Linking.openURL(url));
  return { nav, platform, identity };
}
type Runtime = ReturnType<typeof sessions>;

function Current({ runtime, workspace }: { runtime: Runtime; workspace: Workspace }) {
  const { nav, platform } = runtime;
  const { gate } = nav;
  const [{ active, blur, focus }] = useState(() => appVisibility(foreground));
  const state = useSyncExternalStore(gate.subscribe, gate.snapshot);
  const signedIn = gate.signedIn();
  useEffect(() => {
    const listener = AppState.addEventListener("change", (mode) => {
      if (mode !== "active" || !active()) gate.pause();
      else void gate.wake();
    });
    // Android can lose window focus while the OS still calls the app active.
    const lost =
      Platform.OS === "android"
        ? AppState.addEventListener("blur", () => {
            blur();
            gate.pause();
          })
        : null;
    const gained =
      Platform.OS === "android"
        ? AppState.addEventListener("focus", () => {
            focus();
            if (active() && gate.snapshot().state === "locked") void gate.wake();
          })
        : null;
    if (!active()) gate.pause();
    return () => {
      listener.remove();
      lost?.remove();
      gained?.remove();
    };
  }, [gate, active, blur, focus]);
  useEffect(() => {
    const stop = listenForInbox(taps, active, gate);
    return stop;
  }, [gate, signedIn, active]);
  useEffect(() => {
    if (!signedIn) return;
    return platform.listen(() => {
      if (active() && gate.snapshot().state === "ready") void gate.wake();
    });
  }, [gate, signedIn, platform, active]);
  useEffect(() => {
    if (active() && state.state !== "locked") {
      const frame = requestAnimationFrame(() => {
        if (active() && gate.snapshot() === state) native.reveal();
      });
      return () => cancelAnimationFrame(frame);
    }
  }, [gate, state, active]);

  if (state.state === "signed-out")
    return <SignInScreen origin={workspace.origin} reason={state.reason} submit={gate.signIn} />;
  if (state.state === "ready") {
    const page = state.page;
    switch (page.screen) {
      case "inbox":
        return <InboxScreen nav={nav} {...page} />;
      case "notice":
        return <NoticeScreen nav={nav} {...page} />;
      case "review":
        return <ApprovalScreen nav={nav} review={page.review} />;
      case "settings":
        return <NotificationSettings nav={nav} status={page.status} />;
    }
  }
  const loading = state.state === "checking";
  const offline = state.state === "offline";
  return (
    <Page
      title={loading ? "Checking your session…" : offline ? "Can’t connect" : "Check your inbox"}
      testID={"ocw." + state.state}
    >
      {loading ? (
        <Copy live>Loading current access…</Copy>
      ) : (
        <>
          <Copy live>
            {offline
              ? "Check your connection and refresh."
              : state.state === "locked"
                ? "Refresh to continue."
                : "This item is unavailable."}
          </Copy>
          <Action
            label="Refresh"
            kind="main"
            testID="ocw.reconnect"
            onPress={() => {
              if (active()) void gate.wake();
            }}
          />
          {signedIn ? <Action label="Sign out" onPress={gate.signOut} /> : null}
        </>
      )}
    </Page>
  );
}
export default function App() {
  const [runtime, setRuntime] = useState<Runtime | null>(null);
  useEffect(() => {
    if (scope.screen !== "signed-out") {
      native.reveal();
      return;
    }
    const current = sessions(scope.workspace);
    setRuntime(current);
    return () => {
      current.nav.gate.dispose();
      void current.identity.discard().catch(() => {});
    };
  }, []);
  if (scope.screen === "configuration")
    return (
      <Page title="Workspace unavailable" testID="ocw.configuration">
        <Copy>This app needs a configured workspace. Contact your administrator.</Copy>
      </Page>
    );
  if (!runtime)
    return (
      <Page title="Tandem" testID="ocw.starting">
        <Copy live>Starting…</Copy>
      </Page>
    );
  return <Current workspace={scope.workspace} runtime={runtime} />;
}
