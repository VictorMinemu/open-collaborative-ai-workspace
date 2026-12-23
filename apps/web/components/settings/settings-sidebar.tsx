"use client";

import type { Permission } from "@ocw/contracts";
import { Search, X } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useRef, useState } from "react";
import { SectionSidebar, sectionItemClass } from "@/components/shell/section-sidebar";
import { useShell } from "@/components/shell/shell-context";
import { Input } from "@/components/ui/input";
import { canManageAny, useApprovalPolicyAccess } from "@/lib/approval-policy-queries";
import { useConnectors, useShares } from "@/lib/connector-queries";
import { useKeychain } from "@/lib/keychain-queries";
import { grainStatus, permissionsFailed } from "@/lib/modules";
import { usePermissionCheck, usePermissions } from "@/lib/permissions";
import { accountSections } from "./account-nav";
import { SETTINGS_SECTIONS, type SettingsSection } from "./settings-nav";

export function useSettingsSections() {
  const can = usePermissionCheck();
  const perms = usePermissions();
  // Approval policies: shown when the API says the caller manages the organization or at least one unit (R4); hidden
  // while the answer loads or after a failed fetch, so it never flashes in for someone who manages nothing.
  const approvalAccess = useApprovalPolicyAccess();
  const manageable = canManageAny(approvalAccess.data);
  const workspace = SETTINGS_SECTIONS.filter(
    (s) => (!s.permission || can(s.permission)) && (s.access !== "approval_policies" || manageable),
  );
  // Account entries are everyone's: one of a module (AI chat) leaves only once its grain is decided off, never while
  // permissions load or after a failed fetch (P-08), so it never flashes in or out on a normal load.
  const grainOff = (p: Permission) => grainStatus(perms.data, permissionsFailed(perms), p) === "off";
  // Connections stays while the member still has a connection or an allowed conversation to withdraw, even with
  // connecting off (Bots off; 07.4-14, WINDOWS #196): the page then offers Disconnect and Revoke only.
  const connectOff = grainOff("connector.connect");
  const ownConnections = useConnectors(connectOff);
  const ownShares = useShares(connectOff);
  const withdrawable =
    (ownConnections.data?.connectors.length ?? 0) > 0 || (ownShares.data?.shares.length ?? 0) > 0;
  // Keychain stays while the member has keys to manage, even with keychain use off (Bots off; 07.4 verification): the
  // page and the API keep letting them edit and delete their own keys, so they must be able to find them.
  const keysOff = grainOff("vault.use");
  const ownKeys = useKeychain(keysOff);
  const keysToManage = (ownKeys.data?.personal.length ?? 0) > 0 || (ownKeys.data?.unit.length ?? 0) > 0;
  const account = accountSections(grainOff, { connections: withdrawable, keychain: keysToManage });
  return { account, workspace, perms, approvalAccess };
}

export function SettingsSidebar() {
  const pathname = usePathname();
  const { account, workspace } = useSettingsSections();
  return <SettingsNavigation key={pathname} pathname={pathname} account={account} workspace={workspace} />;
}

function SettingsNavigation({
  account,
  workspace,
  pathname,
}: {
  account: readonly SettingsSection[];
  workspace: readonly SettingsSection[];
  pathname: string;
}) {
  const [filter, setFilter] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const { isDesktop } = useShell();
  const query = filter.trim().toLowerCase();
  const matches = (section: SettingsSection) => section.label.toLowerCase().includes(query);
  const personal = account.filter(matches);
  const shared = workspace.filter(matches);
  const total = personal.length + shared.length;
  const clear = () => {
    setFilter("");
    input.current?.focus();
  };
  return (
    <SectionSidebar
      title="Settings"
      toolbar={
        <div className="relative mx-3 mb-3 shrink-0 md:mt-1">
          <Search
            aria-hidden
            className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            ref={input}
            type="search"
            aria-label="Filter settings"
            placeholder="Filter settings"
            className="rounded-lg pr-10 pl-8 text-[13px] placeholder:text-muted-foreground max-lg:h-11 max-md:text-base [&::-webkit-search-cancel-button]:hidden"
            value={filter}
            onFocus={(event) => {
              if (!isDesktop) event.currentTarget.scrollIntoView({ block: "start" });
            }}
            onChange={(event) => setFilter(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && filter && !event.nativeEvent.isComposing) {
                event.preventDefault();
                event.stopPropagation();
                clear();
              }
            }}
          />
          {filter ? (
            <button
              type="button"
              aria-label="Clear filter"
              className="absolute top-1/2 right-0 flex size-9 -translate-y-1/2 items-center justify-center rounded-lg text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring max-lg:size-11"
              onClick={clear}
            >
              <X className="size-4" />
            </button>
          ) : null}
        </div>
      }
    >
      <nav aria-label="Settings" className="grid grid-cols-1 gap-5">
        {personal.length > 0 ? <NavGroup label="Account" sections={personal} pathname={pathname} /> : null}
        {shared.length > 0 ? <NavGroup label="Workspace" sections={shared} pathname={pathname} /> : null}
      </nav>
      <p role="status" className={total ? "sr-only" : "px-2 py-4 text-center text-muted-foreground text-sm"}>
        {total === 0
          ? "No matching settings"
          : query
            ? `${total} ${total === 1 ? "result" : "results"}`
            : null}
      </p>
    </SectionSidebar>
  );
}

function NavGroup({
  label,
  sections,
  pathname,
}: {
  label: string;
  sections: readonly SettingsSection[];
  pathname: string;
}) {
  const { isDesktop } = useShell();
  const id = `settings-group-${label.toLowerCase()}`;
  return (
    <div role="group" aria-labelledby={id} className="grid grid-cols-1 gap-0.5">
      <div id={id} className="px-2.5 pb-1 font-semibold text-muted-foreground text-xs">
        {label}
      </div>
      {sections.map((s) => {
        const active = pathname === s.href;
        const Icon = s.icon;
        return (
          <Link
            key={s.id}
            ref={active && isDesktop ? revealActiveSection : undefined}
            href={s.href}
            data-testid={`settings-nav-${s.id}`}
            aria-current={active ? "page" : undefined}
            className={sectionItemClass(active)}
          >
            <Icon className="size-4 shrink-0" aria-hidden />
            {s.label}
          </Link>
        );
      })}
    </div>
  );
}

function revealActiveSection(link: HTMLAnchorElement | null) {
  link?.scrollIntoView({ block: "nearest" });
}
