import type { AccountPoolPreview, Device, RuntimeInfo } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Check } from "lucide-react";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { RUNTIMES, RuntimeLogo } from "@/components/work-zone/meta";
import { queryKeys } from "@/lib/queries";
import { cn } from "@/lib/utils";
import { deviceListKey, useDevices, wzKeys } from "@/lib/workzone-queries";
import { CompatFlag, DeviceFacts, DeviceSessions, DeviceSteps, RuntimeChip } from "./devices-settings";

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
    expect(text(html)).toContain("· Update Tandem on this device to use the account pool");
    expect(html).toContain(
      '<span class="text-warning">· Update Tandem on this device to use the account pool</span>',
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

  it("never marks blocked Codex as ready or using a subscription", () => {
    const r = codex({ loggedIn: true, unavailable: "sandbox_unavailable" });
    const d = device({ runtimes: [r], accountSources: sources({ codex: POOL }) });
    expect(text(chip(d, r))).toContain("sandbox");
    expect(facts(d)).not.toContain("Codex runs on");
  });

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
describe("active Work Zone sessions on a device", () => {
  const first = "01a11635-d6e7-7c87-9f17-0000000000d3",
    second = "01a11635-d6e7-7c87-9f17-0000000000d4";
  const sessions = (over: Partial<Device>, owned = true) =>
    render(<DeviceSessions device={device(over)} owned={owned} />);
  it("shows the last contact and daemon version, and distinguishes missing counts from zero", () => {
    const old = sessions({ daemonVersion: null, lastSeenAt: null });
    expect(text(old)).toContain("Daemon version unknown");
    expect(text(old)).toContain("Never connected");
    expect(text(old)).toContain("Active sessions unavailable");
    expect(old).not.toContain("/work-zone/");
    const empty = sessions({ activeSessions: [], activeSessionCount: 0 });
    expect(text(empty)).toContain("Daemon 0.9.0");
    expect(text(empty)).toContain("Last seen");
    expect(empty).toContain(T);
    expect(text(empty)).toContain("No active sessions visible to you");
    expect(empty).not.toContain("/work-zone/");
  });
  it("links only to returned sessions, with distinct names and parked state", () => {
    const html = sessions({
      activeSessionCount: 2,
      activeSessions: [
        { id: first, status: "running" },
        { id: second, status: "host_offline" },
      ],
    });
    expect(html.match(/href="[^"]*"/g)).toEqual([
      `href="/work-zone/${first}"`,
      `href="/work-zone/${second}"`,
    ]);
    const label = text(html);
    expect(label).toContain("2 active sessions visible to you");
    expect(label).toMatch(/Session 1 Working/);
    expect(label).toMatch(/Session 2 Parked/);
    expect(label).not.toContain(first);
    expect(label).not.toContain(second);
    expect(label).not.toContain("Administrator access");
  });
  it("never infers admin rights from team membership and treats an offline host as parked", () => {
    const visible = {
      status: "offline",
      activeSessions: [{ id: first, status: "running" }],
      activeSessionCount: 1,
    } satisfies Partial<Device>;
    const shared = text(sessions({ ...visible, viewerCan: ["device.use"] }, false));
    expect(shared).toContain("1 active session visible to you");
    expect(shared).toContain("Parked");
    expect(shared).not.toContain("Working");
    expect(shared).not.toContain("Administrator access");
    expect(text(sessions({ ...visible, viewerCan: ["device.revoke"] }, false))).toContain(
      "Administrator access",
    );
  });
  it("discloses no links on a revoked device or inconsistent projection", () => {
    for (const value of [{ activeSessionCount: 4 }, { activeSessionCount: 1, revokedAt: T }]) {
      const html = sessions({ ...value, activeSessions: [{ id: first, status: "idle" }] });
      expect(html).not.toContain(first);
      expect(html).not.toContain("4 active sessions");
    }
  });
});

describe("approval instructions", () => {
  it.each(["desktop", "cli"] as const)(
    "accepts a device-initiated code without generating another on %s",
    (tab) => {
      const html = renderToStaticMarkup(
        <DeviceSteps tab={tab} apiUrl="https://ocw.example.com/" onContinue={() => undefined} />,
      );
      expect(html).toContain('data-testid="pair-code-input"');
      expect(html).toContain("key checksum");
      expect(html).not.toContain("--code");
      expect(html).not.toContain('data-testid="pairing-code"');
      if (tab === "cli") expect(html).toContain("ocw-runtime enroll --server https://ocw.example.com");
    },
  );
});

describe("device list identity", () => {
  function Current() {
    const list = useDevices();
    return <>{list.data?.map((row) => row.name).join(",")}</>;
  }
  it("does not render unscoped, incomplete or old sign-in data even when the cache is fresh", () => {
    const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
    const html = () =>
      renderToStaticMarkup(
        <QueryClientProvider client={qc}>
          <Current />
        </QueryClientProvider>,
      );
    const session = { organization: { id: "org" }, user: { id: "dev" }, sessionId: "session" };
    qc.setQueryData(wzKeys.devices, { devices: [device({ name: "Old account" })] });
    qc.setQueryData(deviceListKey("org", "dev", "session"), {
      devices: [device({ name: "Active workstation" })],
    });
    expect(html()).toBe("");
    qc.setQueryData(queryKeys.me, { user: session.user });
    expect(html()).toBe("");
    qc.setQueryData(queryKeys.me, session);
    expect(html()).toBe("Active workstation");
    qc.setQueryData(queryKeys.me, { ...session, sessionId: "next" });
    expect(html()).toBe("");
    qc.clear();
  });
});
