import type { Metadata } from "next";
import { AppPage } from "@/components/apps/app-page";
import { ReviewLink } from "@/components/mini-apps/mini-app-approval";
import { MiniAppPanel } from "@/components/mini-apps/mini-app-panel";
import { PrivateReview } from "@/components/mini-apps/private-review";
import { ModuleGate } from "@/components/shell/module-gate";
import { configuredAppViewer } from "@/lib/mini-app-viewer";

export const metadata: Metadata = { title: "Mini app" };

export default async function MiniAppPage({
  params,
  searchParams,
}: {
  params: Promise<{ appId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { appId } = await params;
  const { draft, review } = await searchParams;
  return (
    <ModuleGate module="mini_apps">
      {typeof draft === "string" ? (
        <PrivateReview appId={appId} id={draft} viewer={configuredAppViewer()} />
      ) : typeof review === "string" ? (
        <ReviewLink appId={appId} id={review} />
      ) : (
        <AppPage appId={appId} older={<MiniAppPanel appId={appId} viewer={configuredAppViewer()} />} />
      )}
    </ModuleGate>
  );
}
