import { createRoot } from "react-dom/client";
import "@/app/globals.css";
import { paintCachedAppearance } from "@/lib/appearance";
import { WorkspaceLogin } from "./client";

import { detachedRoute } from "./router";

const origin = "ocw-app://workspace";
const root = document.getElementById("workspace");
if (!root || window.location.href !== `${origin}/login`) throw new Error("Invalid workspace document");

// ADR-0163: the look painted last in this window, before the first frame.
paintCachedAppearance();
const container = createRoot(root);
async function launch() {
  const value = await window.ocwRoutes?.initial?.();
  const detached = window.ocwRoutes?.initial ? detachedRoute(value as string) : undefined;
  if (detached === null) throw new Error("Invalid window destination");
  container.render(
    <WorkspaceLogin
      detached={detached}
      config={{ apiUrl: origin, wsUrl: `${origin}/ws` }}
      router={{
        replace(path) {
          if (path !== "/login") throw new Error("Unsupported workspace route");
        },
      }}
    />,
  );
}
void launch().catch(() =>
  container.render(<p role="alert">This window is unavailable. Open it again from the workspace.</p>),
);
