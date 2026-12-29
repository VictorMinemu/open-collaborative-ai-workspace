"use client";

import { canonicalFileName, canonicalJson, FolderPath } from "@ocw/contracts";
import {
  FolderCopyOutcome,
  type FolderRecoveryItem,
  FolderRecoveryOutcome,
  type FolderRecoveryQuery,
  FolderRecoveryRequest,
} from "@ocw/contracts/folder-native";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { dateTimeText } from "@/lib/clock";
import { useDesktop } from "@/lib/desktop";
import type { FolderScope } from "./api";
import { localSource, type ReviewBridge, ReviewError } from "./review-api";

type Address = Omit<FolderRecoveryQuery, "cursor">;
export async function saveRecovery(
  bridge: ReviewBridge,
  who: FolderScope,
  address: Address,
  item: FolderRecoveryItem,
  path: string,
  active: () => boolean = () => true,
) {
  const request = FolderRecoveryRequest.parse({ ...address, id: item.id, sha256: item.sha256, path });
  if (who.deviceId !== address.originDeviceId || canonicalFileName(item.path) === canonicalFileName(path))
    throw new ReviewError("denied");
  await localSource(bridge, who, address.folderId, address.revision);
  if (!active()) throw new ReviewError("cancelled");
  const result = FolderCopyOutcome.parse(await bridge.saveFolderRecovery?.(request));
  if (result.kind === "refused") throw new ReviewError(result.code);
  if (result.id !== item.id || result.path !== path) throw new ReviewError("stale");
  await localSource(bridge, who, address.folderId, address.revision);
  return result;
}

export function RecoveryRow({
  item,
  busy,
  save,
}: {
  item: FolderRecoveryItem;
  busy: boolean;
  save: (item: FolderRecoveryItem, path: string) => Promise<boolean>;
}) {
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState("");
  const id = useId();
  const valid =
    FolderPath.safeParse(name).success && canonicalFileName(name) !== canonicalFileName(item.path);
  return (
    <li className="grid min-w-0 gap-2 border-t py-3">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <p className="wrap-anywhere font-mono text-[13px]">{item.path}</p>
          <p className="text-[13px] text-muted-foreground">
            <time dateTime={item.createdAt}>{dateTimeText(new Date(item.createdAt))}</time> · {item.bytes}{" "}
            bytes
            {item.lateSave ? " · Late editor save" : ""}
          </p>
        </div>
        <Button
          className="min-h-11"
          variant="outline"
          disabled={busy}
          onClick={() => setEditing(!editing)}
          aria-expanded={editing}
        >
          {editing ? "Cancel" : "Save a copy"}
        </Button>
      </div>
      {editing ? (
        <div className="grid gap-2">
          <label htmlFor={id}>New relative file name</label>
          <Input
            autoComplete="off"
            spellCheck={false}
            className="min-h-11"
            id={id}
            value={name}
            onChange={(e) => setName(e.target.value)}
            aria-invalid={!!name && !valid}
            disabled={busy}
          />
          <p className="text-[13px] text-muted-foreground">
            Only a new file can be created. The recovery copy stays here.
          </p>
          <Button
            className="min-h-11 justify-self-start"
            disabled={!valid || busy}
            onClick={async () => {
              if (await save(item, name)) {
                setName("");
                setEditing(false);
              }
            }}
          >
            Review copy
          </Button>
        </div>
      ) : null}
    </li>
  );
}
function RecoveryList({
  who,
  bridge,
  address,
}: {
  who: FolderScope;
  bridge: ReviewBridge;
  address: Address;
}) {
  const [page, setPage] = useState<{ cursor?: string }>({});
  const [list, setList] = useState<{ items: FolderRecoveryItem[]; next: string | null } | null>(null);
  const [problem, setProblem] = useState("");
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState("");
  const active = useRef(0);
  const working = useRef(false);
  useEffect(() => {
    const id = ++active.current;
    const current = () => id === active.current;
    const query = { ...address, ...page };
    async function read() {
      setProblem("");
      setList(null);
      await localSource(bridge, who, address.folderId, address.revision);
      if (!current()) return;
      const result = FolderRecoveryOutcome.parse(await bridge.listFolderRecovery?.(query));
      if (result.kind !== "recovery" || canonicalJson(result.query) !== canonicalJson(query))
        throw new ReviewError("stale");
      await localSource(bridge, who, address.folderId, address.revision);
      if (current()) setList(result);
    }
    const fail = () => {
      if (!current()) return;
      active.current++;
      setList(null);
      setSaving(false);
      setProblem("Recovery copies are unavailable. Check this folder and reconnect.");
    };
    void read().catch(fail);
    const check = () => {
      if (current()) void localSource(bridge, who, address.folderId, address.revision).catch(fail);
    };
    const timer = setInterval(check, 10000);
    window.addEventListener("focus", check);
    return () => {
      active.current++;
      clearInterval(timer);
      window.removeEventListener("focus", check);
    };
  }, [address, bridge, page, who]);
  async function save(item: FolderRecoveryItem, path: string) {
    if (working.current) return false;
    const id = active.current;
    working.current = true;
    setSaving(true);
    setNotice("");
    setProblem("");
    try {
      await saveRecovery(bridge, who, address, item, path, () => active.current === id);
      if (id === active.current) setNotice("Saved a copy as " + path + ".");
      return true;
    } catch (error) {
      if (id === active.current) {
        if (error instanceof ReviewError && error.code === "cancelled") setNotice("Copy cancelled.");
        else setProblem("The copy could not be confirmed. Check your folder, refresh and choose a new name.");
      }
      return false;
    } finally {
      working.current = false;
      if (id === active.current) setSaving(false);
    }
  }
  return (
    <DialogBody className="text-sm">
      {problem ? (
        <p role="alert" className="mb-2">
          {problem}
        </p>
      ) : null}
      {!list && !problem ? <p role="status">Checking recovery copies…</p> : null}
      {notice || saving ? (
        <p role="status" className="wrap-anywhere mb-2">
          {saving ? "Waiting for confirmation…" : notice}
        </p>
      ) : null}
      {list?.items.length === 0 ? <p>No recovery copies on this computer.</p> : null}
      <ul>
        {list?.items.map((item) => (
          <RecoveryRow key={item.id} item={item} save={save} busy={saving} />
        ))}
      </ul>
      <div className="flex flex-wrap gap-2">
        <Button
          className="min-h-11"
          variant="outline"
          disabled={saving}
          onClick={() => {
            setPage({});
            setNotice("");
          }}
        >
          Refresh
        </Button>
        {list?.next ? (
          <Button
            className="min-h-11"
            variant="outline"
            disabled={saving}
            onClick={() => {
              if (list.next) setPage({ cursor: list.next });
              setNotice("");
            }}
          >
            More copies
          </Button>
        ) : null}
      </div>
    </DialogBody>
  );
}
export function FolderRecovery({
  scope,
  folderId,
  revision,
  alias,
}: {
  scope: FolderScope;
  folderId: string;
  revision: number;
  alias: string;
}) {
  const bridge = useDesktop();
  const [open, setOpen] = useState(false);
  const { deviceId, ownerId, organizationId } = scope;
  const who = useMemo(() => ({ deviceId, ownerId, organizationId }), [deviceId, ownerId, organizationId]);
  const address = useMemo(
    () => ({ originDeviceId: deviceId, folderId, revision }),
    [deviceId, folderId, revision],
  );
  if (!bridge?.listFolderRecovery || !bridge.saveFolderRecovery) return null;
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger render={<Button variant="outline" className="min-h-11 justify-self-start" />}>
        View recovery copies
      </DialogTrigger>
      {open ? (
        <DialogContent
          className="inset-x-4 max-h-[calc(100dvh-2rem)] gap-4 pb-[max(1rem,env(safe-area-inset-bottom))] sm:max-w-[560px]"
          data-testid="folder-recovery"
        >
          <DialogHeader>
            <DialogTitle className="wrap-anywhere">Recovery copies · {alias}</DialogTitle>
            <DialogDescription>
              Private copies stay on this computer after server expiry. A late editor save may be here.
            </DialogDescription>
          </DialogHeader>
          <RecoveryList
            key={[organizationId, ownerId, deviceId, folderId, revision].join(".")}
            who={who}
            bridge={bridge}
            address={address}
          />
        </DialogContent>
      ) : null}
    </Dialog>
  );
}
