"use client";

import type {
  FileShareAccessRequest,
  FileShareChoices,
  FileShareRequest,
  FileShareReview,
  FileShareRole,
  FileShareSubject,
} from "@ocw/contracts";
import { reviewChoiceLabel } from "@ocw/contracts";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { makeSelection, type ShareSource } from "@/lib/file-sharing-queries";

import { PublicLinkEntry, type PublicTarget } from "./public-link-review";

const field =
  "min-h-11 w-full min-w-0 rounded-lg border bg-background px-3 py-2 text-base focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 sm:text-sm";
const label = "grid min-w-0 gap-2 font-medium text-[13px]";
const reminder = "New people and files need another review. People who leave lose access.";
const tip = "Can view and download eligible files.";
const editTip = "Can edit supported content.";

export function ShareEditor({
  source,
  target,
  choices,
  busy,
  onReview,
  onPublic,
}: {
  source: ShareSource;
  target: FileShareAccessRequest;
  choices: FileShareChoices;
  busy: boolean;
  onReview: (request: FileShareRequest) => void;
  onPublic?: (target: PublicTarget) => void;
}) {
  const [kind, setKind] = useState<FileShareSubject["kind"]>("person");
  const [id, setId] = useState("");
  const [role, setRole] = useState<FileShareRole>("viewer");
  const [ids, setIds] = useState<string[]>([]);
  const people = kind === "team" ? choices.teams : kind === "channel" ? choices.channels : choices.people;
  const chosen = people.find((p) => p.id === id);
  const editable = makeSelection(target, source, ids, "editor") !== null;
  const effective = editable ? role : "viewer";
  const selection = makeSelection(target, source, ids, effective);
  const available = people.some((p) => p.id === id);
  const noun = { team: "team", person: "person", channel: "channel" }[kind];
  return (
    <fieldset className="grid min-w-0 gap-4" disabled={busy}>
      {"item" in source ? (
        <p className="wrap-anywhere font-medium">
          {source.item.name} <span className="text-muted-foreground">· Version {source.item.version}</span>
        </p>
      ) : (
        <div className="grid gap-2">
          <p className="wrap-anywhere font-medium">
            {source.folder.path} · {ids.length} selected
          </p>
          {source.restricted ? (
            <p className="text-muted-foreground">
              Some files in this folder cannot be shared. Only selected files will be included.
            </p>
          ) : null}
          <div className="max-h-52 overflow-y-auto">
            {source.items.map((file) => (
              <label key={file.id} className="flex min-h-11 items-start gap-2 border-t py-2">
                <input
                  className="mt-1 size-4 shrink-0"
                  type="checkbox"
                  checked={ids.includes(file.id)}
                  onChange={(event) => {
                    const next = event.target.checked ? [...ids, file.id] : ids.filter((i) => i !== file.id);
                    setIds(next);
                    if (!makeSelection(target, source, next, "editor")) setRole("viewer");
                  }}
                />
                <span className="min-w-0 wrap-anywhere">
                  <bdi>
                    {file.relativeFolder}
                    {file.name}
                  </bdi>
                  <span className="block text-muted-foreground text-xs">
                    Version {file.version} · {file.canEdit ? "Viewer or editor" : "Viewer only"}
                  </span>
                </span>
              </label>
            ))}
          </div>
        </div>
      )}
      <div className="grid min-w-0 gap-2 sm:grid-cols-[9rem_minmax(0,1fr)]">
        <label className={label}>
          Share with
          <select
            className={field}
            value={kind}
            onChange={(e) => {
              const next = e.target.value;
              if (next === "team" || next === "channel" || next === "person") {
                setKind(next);
                setId("");
              }
            }}
          >
            <option value="person">Person</option>
            <option value="team">Team</option>
            <option value="channel">Channel</option>
          </select>
        </label>
        <label className={label}>
          Recipient
          <select
            className={field}
            disabled={!people.length}
            value={id}
            onChange={(e) => setId(e.target.value)}
          >
            <option value="">
              {people.length
                ? `Choose a ${noun}`
                : `No eligible ${kind === "person" ? "people" : `${noun}s`}`}
            </option>
            {people.map((p) => (
              <option value={p.id} key={p.id}>
                {reviewChoiceLabel(p)}
              </option>
            ))}
          </select>
        </label>
        {chosen?.detail && (
          <p className="wrap-anywhere text-muted-foreground text-xs sm:col-span-2">
            <bdi>{reviewChoiceLabel(chosen)}</bdi>
          </p>
        )}
      </div>
      <div>
        <label className={label}>
          Role
          <select
            className={field}
            value={effective}
            onChange={(e) => setRole(e.target.value === "editor" && editable ? "editor" : "viewer")}
          >
            <option value="viewer">Viewer</option>
            <option value="editor" disabled={!editable}>
              Editor
            </option>
          </select>
        </label>
        <p className="mt-2 text-muted-foreground">
          {tip} {effective === "editor" ? editTip : null}
        </p>
        {!editable ? (
          <p className="mt-1 text-muted-foreground text-xs">
            Only selected files that support editing can be shared with an editor.
          </p>
        ) : null}
      </div>
      <p className="text-muted-foreground">{reminder}</p>
      <Button
        className="min-h-11 justify-self-end"
        disabled={!selection || !available}
        onClick={() => {
          if (selection && available) onReview({ subject: { kind, id }, role: effective, selection });
        }}
      >
        Review access
      </Button>
      {onPublic ? (
        <PublicLinkEntry selection={makeSelection(target, source, ids, "viewer")} onOpen={onPublic} />
      ) : null}
    </fieldset>
  );
}

export function ReviewedAccess({
  source,
  review,
  busy,
  onBack,
  onConfirm,
}: {
  source: ShareSource;
  review: FileShareReview;
  busy: boolean;
  onBack: () => void;
  onConfirm: () => void;
}) {
  const { items, readers, subjectName, subjectDetail, request } = review;
  const kind = { person: "Person", team: "Team", channel: "Channel" }[request.subject.kind];
  const count = readers.length;
  const edit = request.role === "editor";
  return (
    <div className="grid min-w-0 gap-4">
      <p className="wrap-anywhere font-medium">
        {kind} · <bdi>{reviewChoiceLabel({ name: subjectName, detail: subjectDetail })}</bdi> ·{" "}
        {edit ? "Editor" : "Viewer"}
      </p>
      <p>
        {tip} {edit ? editTip : null}
      </p>
      <div>
        <h3 className="font-medium">Included files ({items.length})</h3>
        {"folder" in source && (
          <div className="mt-1 grid min-w-0 gap-1 wrap-anywhere">
            <p>
              Folder · <bdi>{source.folder.path}</bdi>
            </p>
            {items.length < source.items.length && (
              <p>
                {items.length} of {source.items.length} eligible files selected.
              </p>
            )}
            {source.restricted && <p>Some files in this folder cannot be shared.</p>}
          </div>
        )}
        <ul className="mt-1 divide-y">
          {items.map((item) => (
            <li className="wrap-anywhere py-1" key={item.id}>
              <bdi>
                {item.relativeFolder}
                {item.name}
              </bdi>{" "}
              · Version {item.version}
            </li>
          ))}
        </ul>
      </div>
      <div>
        <h3 className="font-medium">People with access ({count})</h3>
        <ul className="mt-1">
          {readers.map((person) => (
            <li key={person.id} className="wrap-anywhere">
              <bdi>{reviewChoiceLabel(person)}</bdi>
            </li>
          ))}
        </ul>
      </div>
      <p>{reminder}</p>
      <p className="text-muted-foreground">Removing access later cannot remove copies already received.</p>
      <div className="flex flex-wrap justify-end gap-2">
        <Button className="min-h-11" disabled={busy} variant="outline" onClick={onBack}>
          Edit selection
        </Button>
        <Button className="min-h-11" disabled={busy || count === 0 || !items.length} onClick={onConfirm}>
          Share with {count} {count === 1 ? "person" : "people"}
        </Button>
      </div>
    </div>
  );
}
