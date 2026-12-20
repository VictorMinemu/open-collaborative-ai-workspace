// Isolated, compile-time-only entry used by the directory packaging test.
import { app } from "electron";
import { openWorkspaceLogin, registerWorkspaceScheme } from "../../src/main/workspace-origin";

if (!app.isPackaged || !process.env.OCW_DESKTOP_USER_DATA) throw new Error("Private package required");
app.setPath("userData", process.env.OCW_DESKTOP_USER_DATA);
app.setName("OCW_PACKAGED_LOGIN_TEST_ENTRY");
registerWorkspaceScheme();
const loopback = process.env.OCW_PACKAGED_LOGIN_LOOPBACK;
if (loopback) {
  // Expose only counters on the proof's main process. Do not forward text,
  // paths, arguments, stacks or any value supplied by the document.
  const counters = { preload: 0, crash: 0, consoleError: 0, sent: 0, failed: 0, network: 0 };
  const ws = loopback.replace(/^http/, "ws");
  const local = (url: string) => url.startsWith(`${loopback}/`) || url === `${ws}/ws`;
  const category = (method: string, resourceType: string) =>
    resourceType === "webSocket" ? 4 : method === "GET" ? 1 : method === "POST" ? 2 : 8;
  // Passive events only. Leave the production admission hooks untouched.
  app.on("session-created", (ses) => {
    ses.webRequest.onSendHeaders(({ url, method, resourceType }) => {
      if (local(url)) counters.sent |= category(method, resourceType);
    });
    ses.webRequest.onErrorOccurred(({ url, method, resourceType, error }) => {
      if (!local(url)) return;
      counters.failed |= category(method, resourceType);
      counters.network ||=
        error === "net::ERR_BLOCKED_BY_CLIENT"
          ? 1
          : error === "net::ERR_FAILED"
            ? 2
            : error === "net::ERR_CONNECTION_REFUSED"
              ? 3
              : error === "net::ERR_ABORTED"
                ? 4
                : 5;
    });
  });
  Object.defineProperty(app, "workspaceCounters", { value: counters });
  app.on("web-contents-created", (_event, contents) => {
    contents.on("preload-error", (_event, _path, error) => {
      counters.preload = error instanceof ReferenceError ? 1 : error instanceof TypeError ? 2 : 3;
    });
    contents.on("render-process-gone", () => {
      counters.crash = 1;
    });
    contents.on("console-message", (event) => {
      if (event.level === "error") counters.consoleError = 1;
    });
  });
}
if (
  loopback !== undefined &&
  (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(loopback) || new URL(loopback).origin !== loopback)
)
  throw new Error("Expected a disposable local API");
app
  .whenReady()
  .then(() =>
    loopback ? openWorkspaceLogin(loopback) : openWorkspaceLogin("https://workspace.invalid", "offline"),
  )
  .catch(() => app.exit(1));
app.on("window-all-closed", () => app.quit());
