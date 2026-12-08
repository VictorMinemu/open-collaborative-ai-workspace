import type { AccountPoolPreview, Device, RuntimeInfo } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Check } from "lucide-react";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { RUNTIMES, RuntimeLogo } from "@/components/work-zone/meta";
import { cn } from "@/lib/utils";
import { CompatFlag, DeviceFacts, RuntimeChip } from "./devices-settings";

/**
 * Settings › Devices runtime chips and subscription facts (07.18.1-14, D-12, D-13): one server answer
 * (`Device.accountSources`) through the shared `runtimeAccountState` rule. The owner's screenshot case: Claude Code
 * installed but not signed in on a fresh Mac the org pool serves said "sign in needed"; it now says "Org account pool".
 * Without `accountSources` (an older API) the chip renders exactly the 07.18 markup.
 */

const T = "2026-12-08T09:00:00.000Z";
const POOL = { source: "pool", strategy: "failover", ready: 1 } as const;

function device(over: Partial<Device> = {}): Device {
  return {
    id: "01a11635-d6e7-7c87-9f17-0000000000d1",
    ownerUserId: "01a11635-d6e7-7c87-9f17-0000000000a1",
    ownerName: "Owen",
    name: "Fresh Mac",
    platform: "darwin",
    status: "online",
    shared: false,
    fullAccessOptIn: false,
    hostKind: "desktop",
    isolatedServer: false,
    shareMaxMode: "default",
    lastSeenAt: T,
    runtimes: [],
    daemonVersion: "0.9.0",
    projectCount: 1,
    revokedAt: null,
    createdAt: T,
    viewerCan: ["device.update", "device.revoke"],
    ...over,
  };
}

const claude = (over: Partial<RuntimeInfo> = {}): RuntimeInfo => ({
  id: "claude-code",
  installed: true,
  version: "2.1.337",
  loggedIn: false,
  ...over,
});
const codex = (over: Partial<RuntimeInfo> = {}): RuntimeInfo => ({
  id: "codex",
  installed: true,
  version: "0.130.0",
  loggedIn: false,
  ...over,
});

const sources = (over: Partial<AccountPoolPreview>): AccountPoolPreview => ({
  "claude-code": { source: "device_login" },
  codex: { source: "device_login" },
  ...over,
});

function render(node: ReactElement): string {
  return renderToStaticMarkup(<QueryClientProvider client={new QueryClient()}>{node}</QueryClientProvider>);
}

const text = (markup: string) =>
  markup
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();

const chip = (d: Device, r: RuntimeInfo) => render(<RuntimeChip device={d} runtime={r} />);

/** The 07.18 chip, verbatim: what every device without `accountSources` must keep rendering. */
function Chip0718({ device: d, runtime: r }: { device: Device; runtime: RuntimeInfo }) {
  return (
    <span
      className={cn(
        "inline-flex max-w-full flex-wrap items-center gap-x-1.5 gap-y-0.5 rounded-md border px-2 py-1 text-xs",
        !(r.installed && r.loggedIn) && "opacity-60",
      )}
    >
      <RuntimeLogo runtime={r.id} className="size-4 rounded-[4px]" />
      {RUNTIMES[r.id].label}
      {r.version ? <span className="text-muted-foreground">{r.version}</span> : null}
      <CompatFlag device={d} runtime={r.id} />
      {!r.installed ? (
        <span className="text-muted-foreground">· not installed</span>
      ) : r.loggedIn ? (
        <Check className="size-3 text-success" aria-label="Signed in" />
      ) : (
        <span className="text-warning">· sign in needed</span>
      )}
    </span>
  );
}

describe("the runtime chip (D-12, D-13)", () => {
  it("not signed in, served by the pool: Org account pool with the ready check, never sign in needed", () => {
    const html = chip(device({ accountSources: sources({ "claude-code": POOL }) }), claude());
    expect(text(html)).toContain("Org account pool");
    expect(html).toContain('aria-label="Org account pool"');
    expect(html).toContain("text-success");
    expect(text(html)).not.toContain("sign in needed");
    expect(html).not.toContain("opacity-60");
  });

  it("signed in and served by the pool: the pool still says what runs it", () => {
    const html = chip(
      device({ accountSources: sources({ "claude-code": POOL }) }),
      claude({ loggedIn: true }),
    );
    expect(text(html)).toContain("Org account pool");
    expect(html).not.toContain("opacity-60");
  });

  it("update needed: the update sentence in the warning tone, dimmed", () => {
    const html = chip(
      device({ accountSources: sources({ "claude-code": { source: "update_needed" } }) }),
      claude({ loggedIn: true }),
    );
    expect(text(html)).toContain("· Update OCW on this device to use the account pool");
    expect(html).toContain(
      '<span class="text-warning">· Update OCW on this device to use the account pool</span>',
    );
    expect(html).toContain("opacity-60");
    expect(text(html)).not.toContain("Org account pool");
  });

  it("not installed wins over the pool", () => {
    const html = chip(
      device({ accountSources: sources({ "claude-code": POOL }) }),
      claude({ installed: false, version: null }),
    );
    expect(text(html)).toContain("· not installed");
    expect(text(html)).not.toContain("Org account pool");
    expect(html).toContain("opacity-60");
  });

  it("the device's own login keeps the Signed in check", () => {
    const html = chip(device({ accountSources: sources({}) }), codex({ loggedIn: true }));
    expect(html).toContain('aria-label="Signed in"');
    expect(html).not.toContain("opacity-60");
  });

  it("not signed in and no pool keeps sign in needed", () => {
    const html = chip(device({ accountSources: sources({}) }), codex());
    expect(text(html)).toContain("· sign in needed");
    expect(html).toContain("opacity-60");
  });

  it("no pool account ready: says so in the warning tone", () => {
    const html = chip(
      device({ accountSources: sources({ codex: { source: "none", resetsAt: null } }) }),
      codex({ loggedIn: true }),
    );
    expect(text(html)).toContain("· No pool account is ready");
    expect(html).toContain("text-warning");
    expect(html).toContain("opacity-60");
  });

  it("without accountSources (an older API) renders exactly the 07.18 markup", () => {
    const old = device({ runtimeCompatibility: { "claude-code": "unsupported" } });
    for (const r of [
      claude(),
      claude({ loggedIn: true }),
      claude({ installed: false, version: null }),
      codex(),
      codex({ loggedIn: true, version: null }),
    ]) {
      expect(chip(old, r)).toBe(render(<Chip0718 device={old} runtime={r} />));
    }
  });
});

describe("whose subscription each runtime runs on (DeviceFacts)", () => {
  const facts = (d: Device, owned = true) => text(render(<DeviceFacts device={d} owned={owned} />));

  it("lists a pool-served runtime as the organization's account pool", () => {
    const d = device({
      runtimes: [claude(), codex({ loggedIn: true })],
      accountSources: sources({ "claude-code": POOL }),
    });
    const t = facts(d);
    expect(t).toContain("Claude Code runs on the organization's account pool");
    expect(t).toContain("Codex runs on your ChatGPT login");
    expect(t).not.toContain("Claude Code runs on your Claude login");
  });

  it("a signed-in runtime the pool serves runs on the pool, not the device's login", () => {
    const d = device({
      runtimes: [claude({ loggedIn: true })],
      accountSources: sources({ "claude-code": POOL }),
    });
    expect(facts(d, false)).toContain("Claude Code runs on the organization's account pool");
    expect(facts(d, false)).not.toContain("Owen's Claude login");
  });

  it("without accountSources keeps today's lines", () => {
    const d = device({ runtimes: [claude({ loggedIn: true }), codex()] });
    const t = facts(d);
    expect(t).toContain("Claude Code runs on your Claude login");
    expect(t).not.toContain("Codex runs on");
    expect(t).not.toContain("account pool");
  });
});
