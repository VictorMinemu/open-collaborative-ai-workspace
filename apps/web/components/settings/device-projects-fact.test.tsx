import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Device, DeviceList, DeviceProjectCreate } from "@ocw/contracts";
import { MutationObserver, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { queryKeys } from "@/lib/queries";
import { deviceListKey, setDeviceProjectCreateMutation } from "@/lib/workzone-queries";
import { DEVICE_PROJECTS_COPY, DeviceProjectsFact } from "./device-projects-fact";
import { DeviceFacts } from "./devices-settings";

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return { ...actual, api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), del: vi.fn() } };
});

vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));

/**
 * Settings › Devices › New projects (07.22-19, D-04, UI-SPEC § 6): whether members can create project folders on a
 * device. The API reports booleans only (set up / not set up), never the folder; the switch is the owner's or a Work
 * Zone admin's, saved optimistically and reverted on a refusal. Static markup in node, plus the mutation options.
 */

const DEVICE = "01a11635-d6e7-7c87-9f17-0000000000d1";
const OTHER = "01a11635-d6e7-7c87-9f17-0000000000d2";
const OWNER = "01a11635-d6e7-7c87-9f17-0000000000a1";
const T = "2026-11-09T09:00:00.000Z";

const ON: DeviceProjectCreate = { supported: true, rootConfigured: true, enabled: true, clone: true };

function device(over: Partial<Device> = {}): Device {
  return {
    id: DEVICE,
    ownerUserId: OWNER,
    ownerName: "Owen",
    name: "Build server",
    platform: "linux",
    status: "online",
    shared: false,
    fullAccessOptIn: false,
    hostKind: "service",
    isolatedServer: false,
    shareMaxMode: "default",
    lastSeenAt: T,
    runtimes: [],
    daemonVersion: "0.9.0",
    projectCount: 1,
    revokedAt: null,
    createdAt: T,
    viewerCan: ["device.update", "device.revoke"],
    projectCreate: ON,
    ...over,
  };
}

function render(node: ReactElement, qc = new QueryClient()): string {
  return renderToStaticMarkup(<QueryClientProvider client={qc}>{node}</QueryClientProvider>);
}

const text = (markup: string) =>
  markup
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, " ")
    .trim();

/** Every opening tag of an element with `data-testid` = `id`. */
const tagsOf = (html: string, id: string) =>
  html.match(new RegExp(`<[a-z]+[^>]*data-testid="${id}"[^>]*>`, "g")) ?? [];

/** The markup of the first element with `data-testid` = `id` (balanced on its tag name). */
function element(html: string, id: string): string {
  const at = html.indexOf(`data-testid="${id}"`);
  if (at < 0) return "";
  const start = html.lastIndexOf("<", at);
  const tag = /^<([a-z]+)/.exec(html.slice(start))?.[1] ?? "div";
  let depth = 0;
  const re = new RegExp(`<${tag}[\\s>]|</${tag}>`, "g");
  re.lastIndex = start;
  for (let m = re.exec(html); m; m = re.exec(html)) {
    depth += m[0].startsWith("</") ? -1 : 1;
    if (depth === 0) return html.slice(start, m.index + m[0].length);
  }
  return html.slice(start);
}

const row = (d: Device, canChange = true) =>
  element(render(<DeviceProjectsFact device={d} canChange={canChange} />), "device-projects");

beforeEach(() => {
  vi.mocked(api.patch).mockReset();
  vi.mocked(toast.success).mockReset();
  vi.mocked(toast.error).mockReset();
});

describe("the New projects fact on a device (Task 1)", () => {
  it("set up and on: the switch is checked, the folder is set up, the tile is the brand tone", () => {
    const html = row(device());
    const t = text(html);
    expect(t).toContain("New projects");
    expect(t).toContain("Members can create projects here");
    expect(t).toContain("Projects folder: set up");
    expect(t).toContain("Members create project folders here from the web. Paths never leave this device.");
    const sw = tagsOf(html, "device-projects-switch")[0] ?? "";
    expect(sw).toContain('aria-label="Members can create projects on Build server"');
    expect(sw).toContain('aria-checked="true"');
    expect(sw).not.toMatch(/\sdata-disabled=""|aria-disabled="true"/);
    expect(tagsOf(html, "device-projects-icon")[0]).toContain("bg-brand-soft text-brand-soft-foreground");
    expect(html).toContain("text-success-text");
    // Never amber: this is not a risk flag.
    expect(html).not.toContain("amber");
    expect(tagsOf(html, "device-projects")[0]).toContain('data-enabled="true"');
  });

  it("set up and off: unchecked, the muted tile", () => {
    const html = row(device({ projectCreate: { ...ON, enabled: false } }));
    expect(text(html)).toContain("Projects folder: set up");
    expect(tagsOf(html, "device-projects-switch")[0]).toContain('aria-checked="false"');
    expect(tagsOf(html, "device-projects-icon")[0]).toContain("bg-muted text-muted-foreground");
    expect(tagsOf(html, "device-projects")[0]).toContain('data-enabled="false"');
  });

  it("not set up on a server: the command in mono, the switch disabled with its visible reason", () => {
    const html = row(device({ projectCreate: { ...ON, rootConfigured: false } }));
    const t = text(html);
    expect(t).toContain(
      "Projects folder: not set up. Set it on the server: ocw-runtime projects-root <folder>",
    );
    expect(html).toMatch(/<code[^>]*font-mono[^>]*>ocw-runtime projects-root &lt;folder&gt;<\/code>/);
    const sw = tagsOf(html, "device-projects-switch")[0] ?? "";
    expect(sw).toMatch(/\sdata-disabled=""|aria-disabled="true"/);
    expect(sw).toContain('aria-checked="false"');
    expect(t).toContain("Set up a projects folder first");
    // The reason is linked to the switch.
    const describedBy = /aria-describedby="([^"]+)"/.exec(sw)?.[1] ?? "";
    expect(describedBy).not.toBe("");
    expect(html).toContain(`id="${describedBy}"`);
    expect(tagsOf(html, "device-projects-icon")[0]).toContain("bg-muted text-muted-foreground");
    expect(t).not.toContain("Choose it in the desktop app");
  });

  it("not set up on a desktop device: where to choose it in the desktop app", () => {
    const html = row(device({ hostKind: "desktop", projectCreate: { ...ON, rootConfigured: false } }));
    const t = text(html);
    expect(t).toContain(
      "Projects folder: not set up. Choose it in the desktop app › Runtime › Projects folder.",
    );
    expect(t).not.toContain("ocw-runtime projects-root");
    expect(tagsOf(html, "device-projects-switch")[0]).toMatch(/\sdata-disabled=""|aria-disabled="true"/);
    expect(t).toContain("Set up a projects folder first");
  });

  it("a runtime too old to announce it: the update sentence and no switch", () => {
    const html = row(device({ projectCreate: null }));
    expect(text(html)).toContain("Update the runtime on this device to create projects from the web.");
    expect(tagsOf(html, "device-projects-switch")).toHaveLength(0);
    expect(text(html)).not.toContain("Projects folder");
  });

  it("an API that does not report it yet: no row", () => {
    expect(
      tagsOf(
        render(<DeviceProjectsFact device={device({ projectCreate: undefined })} canChange />),
        "device-projects",
      ),
    ).toHaveLength(0);
  });

  it("offline: the last known values, as of when it was last seen; the switch stays usable", () => {
    const html = row(
      device({ status: "offline", lastSeenAt: new Date(Date.now() - 3 * 3_600_000).toISOString() }),
    );
    expect(text(html)).toContain("Projects folder: set up · as of 3 hours ago");
    expect(tagsOf(html, "device-projects-switch")[0]).not.toMatch(/\sdata-disabled=""|aria-disabled="true"/);
  });

  it("a viewer who may not change it sees On or Off instead of the switch", () => {
    const on = row(device(), false);
    expect(tagsOf(on, "device-projects-switch")).toHaveLength(0);
    expect(tagsOf(on, "device-projects-state")[0]).toBeDefined();
    expect(text(element(on, "device-projects-state"))).toBe("On");
    const off = row(device({ projectCreate: { ...ON, enabled: false } }), false);
    expect(text(element(off, "device-projects-state"))).toBe("Off");
    expect(text(on)).toContain("Members can create projects here");
  });

  it("the switch has a 44 px hit area below 768", () => {
    expect(tagsOf(row(device()), "device-projects-switch")[0]).toContain("max-md:after:-inset-3");
  });

  it("never shows a folder: no path-like text in any state", () => {
    const states: Device[] = [
      device(),
      device({ projectCreate: { ...ON, enabled: false } }),
      device({ projectCreate: { ...ON, rootConfigured: false } }),
      device({ hostKind: "desktop", projectCreate: { ...ON, rootConfigured: false } }),
      device({ projectCreate: null }),
      device({ status: "offline" }),
    ];
    for (const d of states) {
      for (const canChange of [true, false]) {
        const t = text(row(d, canChange));
        expect(t, JSON.stringify(d.projectCreate)).not.toMatch(/[/\\~]/);
        expect(t).not.toContain("OCW Projects");
      }
    }
  });

  it("sits in DeviceFacts after Full access and before Isolated server", () => {
    const html = render(<DeviceFacts device={device()} owned />);
    const full = html.indexOf('data-testid="device-full-access"');
    const projects = html.indexOf('data-testid="device-projects"');
    const isolated = html.indexOf('data-testid="device-isolated-server"');
    expect(full).toBeGreaterThan(-1);
    expect(projects).toBeGreaterThan(full);
    expect(isolated).toBeGreaterThan(projects);
    // The owner gets the switch.
    expect(tagsOf(html, "device-projects-switch")).toHaveLength(1);
  });

  it("DeviceFacts: the owner (device.update) or a Work Zone admin may change it, anyone else reads it", () => {
    const html = render(<DeviceFacts device={device({ viewerCan: [] })} owned={false} />);
    expect(tagsOf(html, "device-projects-switch")).toHaveLength(0);
    expect(tagsOf(html, "device-projects-state")).toHaveLength(1);
    const source = readFileSync(join(__dirname, "devices-settings.tsx"), "utf8");
    expect(source).toMatch(/useCan\("work_zone\.manage"\)/);
    expect(source).toMatch(/viewerCan\?\.includes\("device\.update"\)/);
  });
});

describe("saving the switch (Task 1)", () => {
  function client(): QueryClient {
    const qc = new QueryClient();
    const list: DeviceList = {
      devices: [device(), device({ id: OTHER, name: "Laptop", projectCreate: { ...ON, enabled: false } })],
    };
    qc.setQueryData(queryKeys.me, {
      organization: { id: "org" },
      user: { id: "viewer" },
      sessionId: "login",
    });
    qc.setQueryData(deviceListKey("org", "viewer", "login"), list);
    return qc;
  }
  const cached = (qc: QueryClient, id: string) =>
    qc.getQueryData<DeviceList>(deviceListKey("org", "viewer", "login"))?.devices.find((d) => d.id === id)
      ?.projectCreate;

  it("sends only { projectCreateEnabled }, shows the change at once and toasts it", async () => {
    let resolve: (v: { ok: true }) => void = () => {};
    vi.mocked(api.patch).mockReturnValue(new Promise((r) => (resolve = r)));
    const qc = client();
    const done = new MutationObserver(qc, setDeviceProjectCreateMutation(qc)).mutate({
      id: DEVICE,
      name: "Build server",
      enabled: false,
    });
    await vi.waitFor(() => expect(api.patch).toHaveBeenCalledTimes(1));
    expect(vi.mocked(api.patch).mock.calls[0]?.[0]).toBe(`/api/v1/devices/${DEVICE}`);
    expect(vi.mocked(api.patch).mock.calls[0]?.[1]).toMatchObject({ body: { projectCreateEnabled: false } });
    const sent = vi.mocked(api.patch).mock.calls[0]?.[1] as { body: object } | undefined;
    expect(Object.keys(sent?.body ?? {})).toEqual(["projectCreateEnabled"]);
    // Optimistic: the cache already says off; the other device is untouched.
    expect(cached(qc, DEVICE)?.enabled).toBe(false);
    expect(cached(qc, OTHER)?.enabled).toBe(false);
    resolve({ ok: true });
    await done;
    expect(toast.success).toHaveBeenCalledWith("Project creation is off on Build server");
  });

  it("sends no change after sign-out or a change of session while cancelling a stale read", async () => {
    for (const replace of [false, true]) {
      const qc = client();
      if (!replace) qc.removeQueries({ queryKey: queryKeys.me });
      if (replace) {
        const cancel = qc.cancelQueries.bind(qc);
        vi.spyOn(qc, "cancelQueries").mockImplementation(async (...args) => {
          await cancel(...args);
          qc.setQueryData(queryKeys.me, {
            organization: { id: "org" },
            user: { id: "viewer" },
            sessionId: "next",
          });
        });
      }
      vi.mocked(api.patch).mockResolvedValue({ ok: true });
      const change = new MutationObserver(qc, setDeviceProjectCreateMutation(qc)).mutate({
        id: DEVICE,
        name: "Build server",
        enabled: false,
      });
      await expect(change).rejects.toThrow("Device list unavailable");
      expect(api.patch).not.toHaveBeenCalled();
      expect(cached(qc, DEVICE)?.enabled).toBe(true);
      qc.clear();
    }
  });

  it("turning it on toasts the on sentence", async () => {
    vi.mocked(api.patch).mockResolvedValue({ ok: true });
    const qc = client();
    await new MutationObserver(qc, setDeviceProjectCreateMutation(qc)).mutate({
      id: OTHER,
      name: "Laptop",
      enabled: true,
    });
    expect(toast.success).toHaveBeenCalledWith("Members can create projects on Laptop");
    expect(DEVICE_PROJECTS_COPY.toastOn("Laptop")).toBe("Members can create projects on Laptop");
  });

  it("a refusal reverts the switch and toasts the fixed sentence", async () => {
    vi.mocked(api.patch).mockRejectedValue(new Error("forbidden"));
    const qc = client();
    await expect(
      new MutationObserver(qc, setDeviceProjectCreateMutation(qc)).mutate({
        id: DEVICE,
        name: "Build server",
        enabled: false,
      }),
    ).rejects.toThrow();
    expect(cached(qc, DEVICE)?.enabled).toBe(true);
    expect(toast.error).toHaveBeenCalledWith("Couldn't change this setting. Try again.");
    expect(toast.success).not.toHaveBeenCalled();
  });
});
