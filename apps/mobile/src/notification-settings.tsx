import { Linking } from "react-native";
import { Action, Copy, Group, Page } from "./native-ui";
import type { Navigation } from "./navigation";
import type { AlertState } from "./notification-consent";

const states: Record<AlertState, string> = {
  on: "Notifications are on for this phone.",
  off: "Notifications are off for this phone.",
  denied: "Permission denied. Allow alerts in this phone’s settings, then return to Tandem.",
  unsupported: "This phone does not support notifications.",
  unconfigured: "Your workspace has not configured delivery for this phone.",
  "missing-token": "This phone has no notification token. You can check again later.",
  reconnect: "Reconnect to check this phone’s notification status.",
  busy: "A notification request is already in progress.",
};

export function NotificationSettings({ nav, status }: { nav: Navigation; status: AlertState }) {
  const back = () => nav.list("approvals");
  const refresh = () => nav.settings("refresh");
  return (
    <Page title="Notifications" testID="ocw.settings" back={back} onRefresh={refresh}>
      <Copy>Get a private alert when something needs your attention. Details stay in the signed-in app.</Copy>
      <Group>
        <Copy kind="label">This phone</Copy>
        <Copy live testID={status === "denied" ? "ocw.permission-denied" : "ocw.alert-state"}>
          {states[status]}
        </Copy>
        {status === "denied" ? (
          <Action
            label="Open app settings"
            onPress={() => {
              void Linking.openSettings().catch(() => {});
            }}
          />
        ) : null}
        {["off", "reconnect", "missing-token"].includes(status) ? (
          <Action
            label="Enable notifications"
            testID="ocw.enable"
            kind="main"
            onPress={() => nav.settings("enable")}
          />
        ) : null}
        {status === "off" ? <Action label="Keep notifications off" onPress={back} /> : null}
        {status !== "off" ? (
          <Action
            label="Disable notifications"
            testID="ocw.disable"
            onPress={() => nav.settings("disable")}
          />
        ) : null}
        <Action label="Check status" testID="ocw.status" onPress={refresh} />
      </Group>
      <Copy kind="hint">
        You can always refresh your inbox in the app. Turning alerts off here affects only this phone.
      </Copy>
    </Page>
  );
}
