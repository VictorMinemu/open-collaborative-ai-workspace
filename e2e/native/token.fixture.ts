// Copied only into the temporary synthetic tree after checking the ordinary
// export for provider fixtures. The fixture host returns a synthetic native token
// or no token, with rotation controlled independently of the app under test.
export async function OCWTestDeviceToken(platform: "ios" | "android"): Promise<string | null> {
  if (
    process.env.EXPO_PUBLIC_OCW_VARIANT !== "sandbox" ||
    process.env.EXPO_PUBLIC_OCW_ORIGIN !== "https://127.0.0.1:6978"
  )
    return null;
  const url = "https://127.0.0.1:6978/__chmu/device/" + platform;
  const controller = new AbortController();
  const stop = setTimeout(() => controller.abort(), 5000);
  try {
    const response = await fetch(url, {
      method: "GET",
      credentials: "omit",
      redirect: "error",
      cache: "no-store",
      signal: controller.signal,
    });
    if (controller.signal.aborted || response.status !== 200 || response.url !== url) return null;
    const input = await response.text();
    return !controller.signal.aborted && /^[a-f0-9]{64}$/u.test(input) ? input : null;
  } catch {
    return null;
  } finally {
    clearTimeout(stop);
  }
}
