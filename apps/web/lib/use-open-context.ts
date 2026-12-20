"use client";

import { usePathname, useSearchParams } from "next/navigation";
import { useEffect } from "react";
import { create } from "zustand";
import { askRefusal, type FileItem } from "./file-actions";
import { type AskContext, contextChipLabel, formatContextParam, openContextOf } from "./open-context";

type Source = {
  main: AskContext | null;
  thread: AskContext | null;
  file: FileItem | null;
  dialog: FileItem | null;
};
const useSource = create<Source>(() => ({ main: null, thread: null, file: null, dialog: null }));

/** The currently mounted, authorized view owns its label. Never look up names from URL parameters alone. */
export function useOfferContext(
  kind: "channel" | "work_session" | "thread",
  id: string,
  label: string | null,
  root?: string,
) {
  useEffect(() => {
    if (!label) return;
    const item: AskContext = {
      ref:
        kind === "work_session"
          ? { kind, sessionId: id }
          : kind === "thread"
            ? { kind, conversationId: id, rootMessageId: root ?? "" }
            : { kind, conversationId: id },
      label,
    };
    const key = kind === "thread" ? "thread" : "main";
    useSource.setState({ [key]: item });
    return () => {
      if (useSource.getState()[key] === item) useSource.setState({ [key]: null });
    };
  }, [kind, id, label, root]);
}
export function useOfferFile(file: FileItem | null, slot: "file" | "dialog") {
  useEffect(() => {
    if (!file || askRefusal(file)) return;
    useSource.setState({ [slot]: file });
    return () => {
      if (useSource.getState()[slot] === file) useSource.setState({ [slot]: null });
    };
  }, [file, slot]);
}
export function useOpenContext(enabled: boolean, self: string, agentId?: string | null) {
  const path = usePathname();
  const params = useSearchParams();
  const source = useSource();
  const thread = source.thread?.ref;
  const current = openContextOf(path, params, thread?.kind === "thread" ? thread.rootMessageId : null, self);
  const entry = current?.kind === "thread" ? source.thread : source.main;
  const file = source.dialog ?? source.file;
  if (!enabled) return { suggestion: null, file: null };
  if (file) return { suggestion: null, file: file.agent?.id === agentId ? file : null };
  if (!current || !entry || formatContextParam(current) !== formatContextParam(entry.ref))
    return { suggestion: null, file: null };
  return { suggestion: { ref: current, label: contextChipLabel(current, entry.label) }, file: null };
}
