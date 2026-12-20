import { MiniApps } from "@/components/mini-apps/mini-apps";
import { ModuleGate } from "@/components/shell/module-gate";
import { configuredAppViewer } from "@/lib/mini-app-viewer";

export default function MiniAppsPage() {
  return (
    <ModuleGate module="mini_apps">
      <MiniApps viewer={configuredAppViewer()} />
    </ModuleGate>
  );
}
