// This source is staged only in the synthetic app after the ordinary export
// scan. The host can arm a fixed alert once per protected operator action.
type Sender<T extends string> = {
  getPermissionsAsync(): Promise<unknown>;
  SchedulableTriggerInputTypes: { TIME_INTERVAL: T };
  setNotificationHandler(handler: {
    handleNotification(): Promise<{
      shouldShowBanner: boolean;
      shouldShowList: boolean;
      shouldPlaySound: boolean;
      shouldSetBadge: boolean;
    }>;
  }): void;
  scheduleNotificationAsync(request: {
    content: { title: string; body: string; sound: false };
    trigger: { type: T; seconds: number; repeats: false; channelId?: string };
  }): Promise<string>;
};
let running = false;
export function OCWSyntheticDelivery<T extends string>(
  os: "ios" | "android",
  local: Sender<T>,
  eligible: () => Promise<boolean>,
) {
  if (
    running ||
    process.env.EXPO_PUBLIC_OCW_VARIANT !== "sandbox" ||
    process.env.EXPO_PUBLIC_OCW_ORIGIN !== "https://127.0.0.1:6978"
  )
    return;
  running = true;
  const url = "https://127.0.0.1:6978/__chmu/alert/" + os;
  local.setNotificationHandler({
    async handleNotification() {
      return { shouldShowBanner: true, shouldShowList: true, shouldPlaySound: false, shouldSetBadge: false };
    },
  });
  const end = Date.now() + 30 * 60_000;
  async function check() {
    const controller = new AbortController();
    const stop = setTimeout(() => controller.abort(), 5000);
    try {
      if (!(await eligible())) return;
      const permission = await local.getPermissionsAsync();
      if (
        !permission ||
        typeof permission !== "object" ||
        !("granted" in permission) ||
        permission.granted !== true
      )
        return;
      const res = await fetch(url, {
        method: "GET",
        credentials: "omit",
        redirect: "error",
        cache: "no-store",
        signal: controller.signal,
      });
      if (res.status !== 200 || res.url !== url || (await res.text()) !== "generic") return;
      // Permission can change while the private fixture is answering. A late
      // response must never schedule an alert, even if the transport ignored abort.
      if (!(await eligible()) || controller.signal.aborted || Date.now() >= end) return;
      await local.scheduleNotificationAsync({
        content: { title: "Tandem", body: "Open the app to check your inbox.", sound: false },
        trigger: {
          type: local.SchedulableTriggerInputTypes.TIME_INTERVAL,
          seconds: 8,
          repeats: false,
          ...(os === "android" ? { channelId: "ocw-inbox" } : {}),
        },
      });
    } catch {
      // A failed injection cannot satisfy the screen or delivery checks.
    } finally {
      clearTimeout(stop);
      if (Date.now() < end) setTimeout(check, 2000);
    }
  }
  void check();
}
