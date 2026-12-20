/** Also used by the telemetry preload. Keep independent of the server and model packages. */
export function privateMiniAppRequest(url?: string, host?: string, publicOrigin?: string | null) {
  const path = url?.split("?", 1)[0] ?? "";
  if (path === "/p" || path.startsWith("/p/") || /\/mini-apps\/[^/]+\/public\//.test(path)) return true;
  if (!host || !publicOrigin) return false;
  try {
    return new URL("https://" + host).hostname.replace(/\.+$/, "") === new URL(publicOrigin).hostname;
  } catch {
    return true;
  }
}
