import { lazy, type ReactNode } from "react";
import SettingsLayout from "@/app/(app)/settings/layout";
import { useSettingsSections } from "@/components/settings/settings-sidebar";
import { ModuleSkeleton } from "@/components/shell/module-gate";
import type { LocalRoute } from "./router";
import { PageUnavailable } from "./routes";

export const settingsPages = {
  "/settings": lazy(() => import("@/app/(app)/settings/page")),
  "/settings/account-pool": lazy(() => import("@/app/(app)/settings/account-pool/page")),
  "/settings/ai-chat": lazy(() => import("@/app/(app)/settings/ai-chat/page")),
  "/settings/appearance": lazy(() => import("@/app/(app)/settings/appearance/page")),
  "/settings/approval-policies": lazy(() => import("@/app/(app)/settings/approval-policies/page")),
  "/settings/bot-policy": lazy(() => import("@/app/(app)/settings/bot-policy/page")),
  "/settings/bots-runtime": lazy(() => import("@/app/(app)/settings/bots-runtime/page")),
  "/settings/company-appearance": lazy(() => import("@/app/(app)/settings/company-appearance/page")),
  "/settings/connections": lazy(() => import("@/app/(app)/settings/connections/page")),
  "/settings/devices": lazy(() => import("@/app/(app)/settings/devices/page")),
  "/settings/dictation": lazy(() => import("@/app/(app)/settings/dictation/page")),
  "/settings/dictation-language": lazy(() => import("@/app/(app)/settings/dictation-language/page")),
  "/settings/digest": lazy(() => import("@/app/(app)/settings/digest/page")),
  "/settings/keychain": lazy(() => import("@/app/(app)/settings/keychain/page")),
  "/settings/marketplace": lazy(() => import("@/app/(app)/settings/marketplace/page")),
  "/settings/mcp-servers": lazy(() => import("@/app/(app)/settings/mcp-servers/page")),
  "/settings/messaging": lazy(() => import("@/app/(app)/settings/messaging/page")),
  "/settings/models": lazy(() => import("@/app/(app)/settings/models/page")),
  "/settings/modules": lazy(() => import("@/app/(app)/settings/modules/page")),
  "/settings/notifications": lazy(() => import("@/app/(app)/settings/notifications/page")),
  "/settings/organization": lazy(() => import("@/app/(app)/settings/organization/page")),
  "/settings/people": lazy(() => import("@/app/(app)/settings/people/page")),
  "/settings/profile": lazy(() => import("@/app/(app)/settings/profile/page")),
  "/settings/sandbox": lazy(() => import("@/app/(app)/settings/sandbox/page")),
  "/settings/search": lazy(() => import("@/app/(app)/settings/search/page")),
  "/settings/security": lazy(() => import("@/app/(app)/settings/security/page")),
  "/settings/web-search": lazy(() => import("@/app/(app)/settings/web-search/page")),
  "/settings/work-zone": lazy(() => import("@/app/(app)/settings/work-zone/page")),
  "/settings/work-zone-policy": lazy(() => import("@/app/(app)/settings/work-zone-policy/page")),
} as const;

// The sidebar and direct links share the same permission decision, including
// withdrawal of personal connections and keys after their module was disabled.
export function SettingsAccess({ pathname, children }: { pathname: string; children: ReactNode }) {
  const { account, workspace, perms, approvalAccess } = useSettingsSections();
  const section = [...workspace, ...account].find((entry) => entry.href === pathname);
  if (perms.isPending || (pathname === "/settings/approval-policies" && approvalAccess.isPending))
    return <ModuleSkeleton />;
  if (
    !section ||
    (perms.isError && (section.permission || section.access)) ||
    (section.access && approvalAccess.isError)
  )
    return <PageUnavailable />;
  return children;
}

export default function SettingsContent({ route }: { route: LocalRoute }) {
  const path = route.pathname;
  if (!Object.hasOwn(settingsPages, path)) return <PageUnavailable />;
  const Page = settingsPages[path as keyof typeof settingsPages];
  return (
    <SettingsLayout>
      <SettingsAccess pathname={path}>
        <Page />
      </SettingsAccess>
    </SettingsLayout>
  );
}
