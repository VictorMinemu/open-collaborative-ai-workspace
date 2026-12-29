import { requireNativeModule } from "expo";
import * as Notifications from "expo-notifications";
import * as SecureStore from "expo-secure-store";
import type { NativeDeployment, NativePlatform } from "../../../packages/contracts/src/native-notices";
import type { NativeBridge } from "./bridge";
import { type DeviceNotifications, devicePermission, type Permission } from "./notification-consent";
import type { TapSource } from "./notification-tap";
import type { PrivateStorage } from "./secure-installation";

export const native: NativeBridge = requireNativeModule("OCWInbox");
const protection = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
  keychainService: "dev.ocw.alert.v1",
};
export const privateStorage: PrivateStorage = {
  generation: () => native.generation(),
  get: (key) => SecureStore.getItemAsync(key, protection),
  set: (key, value) => SecureStore.setItemAsync(key, value, protection),
  clear: (key) => SecureStore.deleteItemAsync(key, protection),
};

export const taps: TapSource = {
  async pending() {
    return Notifications.getLastNotificationResponse() !== null;
  },
  clear() {
    Notifications.clearLastNotificationResponse();
  },
  listen(invalidate) {
    const subscription = Notifications.addNotificationResponseReceivedListener(invalidate);
    return () => subscription.remove();
  },
};

const channel = "ocw-inbox";
function permissionOf(os: NativePlatform, info: Notifications.NotificationPermissionsStatus): Permission {
  // iOS provisional and ephemeral delivery do not establish explicit consent.
  return devicePermission(
    info,
    os === "android" ||
      (info.ios?.status === Notifications.IosAuthorizationStatus.AUTHORIZED && info.ios.allowsAlert === true),
  );
}
async function androidChannel() {
  const result = await Notifications.setNotificationChannelAsync(channel, {
    name: "Tandem inbox",
    importance: Notifications.AndroidImportance.DEFAULT,
    lockscreenVisibility: Notifications.AndroidNotificationVisibility.PRIVATE,
    enableVibrate: false,
    showBadge: false,
    sound: null,
  });
  return !!result && result.importance !== Notifications.AndroidImportance.NONE;
}

export function platformNotifications(os: NativePlatform, deployment: NativeDeployment) {
  const local = Notifications.setAutoServerRegistrationEnabledAsync(false).then(
    () => true,
    () => false,
  );
  let changed: string | null = null;
  let pending = false;
  const actual = (token: Notifications.DevicePushToken): string | null =>
    token.type === os && typeof token.data === "string" ? token.data : null;
  const device: DeviceNotifications = {
    async permission() {
      if (!(await local)) return "unsupported";
      const status = permissionOf(os, await Notifications.getPermissionsAsync());
      if (status === "granted" && os === "android") {
        const current = await Notifications.getNotificationChannelAsync(channel);
        if (current?.importance === Notifications.AndroidImportance.NONE) return "denied";
      }
      return status;
    },
    async request() {
      if (!(await local)) return "unsupported";
      if (os === "android" && !(await androidChannel())) return "denied";
      return permissionOf(
        os,
        await Notifications.requestPermissionsAsync({
          ios: { allowAlert: true, allowBadge: false, allowSound: false, allowProvisional: false },
        }),
      );
    },
    async token() {
      if (deployment !== "production") return null;
      if (!(await local) || (os === "android" && !(await androidChannel()))) return null;
      // Do not recursively ask for a token inside a registration event.
      if (changed) {
        const current = changed;
        changed = null;
        return current;
      }
      pending = true;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const result = await Promise.race([
          Notifications.getDevicePushTokenAsync().then(actual),
          new Promise<null>((resolve) => {
            timer = setTimeout(() => resolve(null), 10000);
          }),
        ]);
        return result;
      } finally {
        pending = false;
        clearTimeout(timer);
      }
    },
  };
  function listen(changedWhileSignedIn: () => void) {
    if (deployment !== "production") return () => {};
    const subscription = Notifications.addPushTokenListener((token) => {
      if (pending) return;
      const value = actual(token);
      if (!value) return;
      changed = value;
      changedWhileSignedIn();
    });
    return () => {
      subscription.remove();
      changed = null;
    };
  }
  return { device, listen };
}
