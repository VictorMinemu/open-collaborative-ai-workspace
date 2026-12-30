import { lazy, useEffect } from "react";
import { useRouter } from "./navigation";
import { home, type LocalRoute } from "./router";

const Conversations = lazy(() => import("./conversations").then((m) => ({ default: m.ConversationContent })));
const Settings = lazy(() => import("./settings"));
const Operations = lazy(() => import("./operations"));
const Workspace = lazy(() => import("./workspace"));

export function PageUnavailable() {
  return (
    <section className="m-auto p-8" role="status" data-testid="installed-unavailable">
      <h1 className="font-medium text-lg">Page unavailable</h1>
      <p>This address is unavailable in the installed workspace.</p>
    </section>
  );
}

function Home() {
  const router = useRouter();
  useEffect(() => {
    router.replace(home);
  }, [router]);
  return null;
}

/** Called only inside the signed-in AppLayout. No fallback can leave this document. */
export function InstalledRoutes({ route }: { route: LocalRoute }) {
  switch (route.kind) {
    case "home":
      return <Home />;
    case "settings":
      return <Settings route={route} />;
    case "hr":
    case "messaging":
    case "mini-apps":
    case "search":
    case "bots":
    case "skills":
    case "memory":
    case "connectors":
    case "teams":
      return <Operations route={route} />;
    case "agent":
    case "chat":
    case "channel":
    case "dm":
    case "ai":
    case "approvals":
      return <Conversations route={route} />;
    case "work-home":
    case "work-session":
    case "work-terminal":
    case "work-projects":
    case "work-people":
    case "work-project":
      return <Workspace route={route} />;
    default:
      return <PageUnavailable />;
  }
}
