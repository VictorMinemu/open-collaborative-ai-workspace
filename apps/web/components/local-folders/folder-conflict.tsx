"use client";

import { canonicalFileName, type FolderChange, FolderPath } from "@ocw/contracts";
import type { FolderComparisonItem, FolderSelectionChoice } from "@ocw/contracts/folder-native";
import { CheckCircle2, TriangleAlert } from "lucide-react";
import { useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

export function changeName({ before, after, kind }: FolderChange) {
  return kind === "renamed" ? before.path + " → " + after.path : (before ?? after).path;
}
export const changeLabels = {
  edited: "Edited",
  renamed: "Renamed",
  mode: "Mode changed",
  removed: "Removed",
  added: "Added",
};
export function decisionLabel(choice: FolderSelectionChoice) {
  switch (choice.decision) {
    case "copy":
      return "Save a copy · " + choice.path;
    case "keep":
      return "Keep local";
    case "apply":
      return choice.remove ? "Selected with removal" : "Selected";
  }
}
export function FolderConflict({
  item,
  choice,
  choose,
  compare,
  enabled,
}: {
  item: FolderComparisonItem;
  choice?: FolderSelectionChoice;
  choose: (next: FolderSelectionChoice | null) => void;
  compare: () => void;
  enabled: boolean;
}) {
  const { change, status, reason, itemId } = item;
  const [copy, setCopy] = useState(choice?.decision === "copy" ? choice.path : "");
  const [editing, setEditing] = useState(false);
  const id = useId();
  if (status === "withheld")
    return (
      <div className="grid gap-2 rounded-lg border p-3">
        <p>
          Withheld.{" "}
          {reason === "uncertain"
            ? "The last change could not be confirmed. Check local recovery copies."
            : "There is no complete, safe comparison for this file."}{" "}
          No removal is assumed.
        </p>
        <Button className="min-h-11 justify-self-start" variant="outline" onClick={compare}>
          Compare again
        </Button>
      </div>
    );
  if (status === "applied" || status === "kept")
    return (
      <p className="flex items-center gap-2">
        <CheckCircle2 className="size-4" aria-hidden />
        {status === "applied" ? "Already applied" : "Kept local"}. This item is complete.
      </p>
    );
  const remove = change.kind === "removed" || change.kind === "renamed";
  const copyAllowed =
    FolderPath.safeParse(copy).success &&
    [change.before, change.after].every((f) => !f || canonicalFileName(copy) !== canonicalFileName(f.path));
  return (
    <div className="grid gap-2 text-sm">
      {status === "conflict" ? (
        <div className="flex gap-2 rounded-lg border p-3">
          <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
          <div>
            <p className="font-medium">Your saved version changed after this work started.</p>
            <p>
              {reason === "occupied"
                ? "A file already exists at the destination."
                : reason === "missing"
                  ? "The original file is missing."
                  : reason === "replaced"
                    ? "A different file now occupies this name."
                    : "Local work differs from the baseline."}{" "}
              Keep your local work or compare again.
            </p>
          </div>
        </div>
      ) : remove ? (
        <p className="wrap-anywhere">
          The returned folder no longer includes <code>{change.before.path}</code>.
          {change.kind === "renamed"
            ? " Selecting this rename removes the old name after saving the new one."
            : " Select removal only if you want to remove the local file."}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {status === "ready" ? (
          <Button
            className="min-h-11"
            variant="outline"
            disabled={!enabled}
            aria-pressed={choice?.decision === "apply"}
            onClick={() => {
              setEditing(false);
              choose(choice?.decision === "apply" ? null : { itemId, decision: "apply", remove });
            }}
          >
            {change.kind === "removed"
              ? "Remove file"
              : change.kind === "renamed"
                ? "Rename and remove old name"
                : "Select change"}
          </Button>
        ) : null}
        <Button
          className="min-h-11"
          variant="outline"
          disabled={!enabled}
          aria-pressed={choice?.decision === "keep"}
          onClick={() => {
            setEditing(false);
            choose(choice?.decision === "keep" ? null : { itemId, decision: "keep" });
          }}
        >
          Keep local
        </Button>
        {change.after ? (
          <Button
            className="min-h-11"
            variant="outline"
            disabled={!enabled}
            aria-expanded={editing}
            onClick={() => {
              if (!editing) choose(null);
              setEditing(!editing);
            }}
          >
            Save a copy
          </Button>
        ) : null}
        {status === "conflict" ? (
          <Button className="min-h-11" variant="ghost" onClick={compare}>
            Compare again
          </Button>
        ) : null}
      </div>
      {editing ? (
        <div className="grid min-w-0 gap-1">
          <label htmlFor={id} className="font-medium">
            New relative file name
          </label>
          <div className="flex flex-wrap gap-2">
            <Input
              className="min-h-11 min-w-0 flex-1 basis-44"
              id={id}
              autoComplete="off"
              spellCheck={false}
              value={copy}
              onChange={(e) => setCopy(e.target.value)}
              aria-invalid={!!copy && !copyAllowed}
              aria-describedby={id + "-help"}
            />
            <Button
              disabled={!enabled || !copyAllowed}
              className="min-h-11"
              variant="outline"
              onClick={() => {
                choose({ itemId, decision: "copy", path: copy });
                setEditing(false);
              }}
            >
              Select copy
            </Button>
          </div>
          <p id={id + "-help"} className="text-[13px] text-muted-foreground">
            Choose a new name in this folder. Existing files will stay untouched.
          </p>
        </div>
      ) : null}
      {choice ? (
        <div className="flex flex-wrap items-center gap-2">
          <p className="wrap-anywhere" role="status">
            {decisionLabel(choice)}
          </p>
          <Button className="min-h-11" variant="ghost" onClick={() => choose(null)}>
            Clear choice
          </Button>
        </div>
      ) : null}
    </div>
  );
}
