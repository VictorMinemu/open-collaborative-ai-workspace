"use client";
import {
  type MeetingDraft,
  PublicationChannels,
  PublicationField,
  PublicationPreview,
  PublishedMinutes,
} from "@ocw/contracts";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { api, isApiError } from "@/lib/api";
import { permalinkPath } from "@/lib/permalink";
import { action, field, lost, meetings, useMeetingRequest } from "./meeting-request";

const labels = {
  summary: "Summary",
  decisions: "Decisions",
  tasks: "Proposed tasks",
  followUps: "Follow-ups",
  uncertainties: "Uncertainties",
};
type Props = { preview: PublicationPreview; busy: boolean; onConfirm: () => void; onCancel: () => void };
export function PublicationReview({ preview, busy, onConfirm, onCancel }: Props) {
  const { channel, audience } = preview;
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => trigger.current?.focus(), []);
  return (
    <div className="grid min-w-0 gap-3">
      <p className="font-medium [overflow-wrap:anywhere]">#{channel.name}</p>
      <p className="text-muted-foreground text-sm">
        {audience.visibility === "public" ? "Public" : "Private"} · {audience.people}{" "}
        {audience.people === 1 ? "person" : "people"} · {audience.agents}{" "}
        {audience.agents === 1 ? "agent" : "agents"}
      </p>
      <p className="max-h-[35dvh] overflow-y-auto whitespace-pre-wrap rounded-md border p-3 [overflow-wrap:anywhere]">
        {preview.body}
      </p>
      <p className="text-sm">
        The channel keeps an independent copy, even after you delete the draft. Membership stays the same.
        Mentions will not notify anyone.
      </p>
      <div className="flex flex-wrap gap-2">
        <Button ref={trigger} className={action} variant="outline" disabled={busy} onClick={onCancel}>
          Cancel
        </Button>
        <Button className={action} disabled={busy} onClick={onConfirm}>
          {busy ? "Publishing…" : "Publish to channel"}
        </Button>
      </div>
    </div>
  );
}

type Published = ReturnType<typeof PublishedMinutes.parse>;
export function PublishDialog({ draft, onLost }: { draft: MeetingDraft; onLost: () => void }) {
  const [open, setOpen] = useState(false);
  const [published, setPublished] = useState<Published | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const path = meetings + "/drafts/" + draft.id;
  const [posting, setPosting] = useState(false);
  const close = () => {
    if (!posting) setOpen(false);
  };
  return (
    <>
      <Button className={action} ref={trigger} variant="outline" onClick={() => setOpen(true)}>
        Share in a project channel
      </Button>
      {published && (
        <Link
          href={permalinkPath({ id: published.channel.id, kind: "channel" }, published.messageId)}
          className="inline-flex min-h-11 items-center font-medium text-sm underline underline-offset-4 [overflow-wrap:anywhere]"
        >
          View post in #{published.channel.name}
        </Link>
      )}
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!next) close();
        }}
      >
        {open && (
          <DialogContent
            finalFocus={trigger}
            showClose={!posting}
            className="min-w-0 max-sm:pb-[max(1.25rem,env(safe-area-inset-bottom))] sm:max-w-lg"
          >
            <DialogHeader>
              <DialogTitle>Share reviewed notes</DialogTitle>
              <DialogDescription>
                Choose a project channel and review exactly what members will see.
              </DialogDescription>
            </DialogHeader>
            <ChannelChoice
              path={path}
              draft={draft}
              onLost={onLost}
              onCancel={close}
              setPosting={setPosting}
              onPublished={(value) => {
                setPublished(value);
                setOpen(false);
              }}
            />
          </DialogContent>
        )}
      </Dialog>
    </>
  );
}

function ChannelChoice({
  path,
  draft,
  onPublished,
  onLost,
  onCancel,
  setPosting,
}: {
  path: string;
  draft: MeetingDraft;
  onPublished: (v: Published) => void;
  onLost: () => void;
  onCancel: () => void;
  setPosting: (v: boolean) => void;
}) {
  const [choices, setChoices] = useState<ReturnType<typeof PublicationChannels.parse>["items"]>([]);
  const [channelId, setId] = useState("");
  const [fields, setFields] = useState<PublicationField[]>(["summary"]);
  const [preview, setPreview] = useState<PublicationPreview | null>(null);
  const [changed, setChanged] = useState(false);
  const { run, busy, error } = useMeetingRequest();
  useEffect(() => {
    void run(
      async (signal) => {
        const result = await api.get(path + "/channels", { schema: PublicationChannels, signal });
        signal.throwIfAborted();
        setChoices(result.items);
      },
      (e) => {
        if (lost(e)) onLost();
      },
    );
  }, [run, path, onLost]);
  useEffect(() => {
    if (!preview) return;
    const timer = setTimeout(
      () => {
        setPreview(null);
        setChanged(true);
      },
      Math.max(0, Date.parse(preview.expiresAt) - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [preview]);
  const failed = (err: unknown) => {
    setPreview(null);
    if (isApiError(err, 409)) setChanged(true);
    if (lost(err)) onLost();
  };
  const review = () =>
    void run(async (signal) => {
      const result = await api.post(path + "/preview", {
        schema: PublicationPreview,
        signal,
        body: { channelId, fields, revision: draft.revision },
      });
      signal.throwIfAborted();
      setChanged(false);
      setPreview(result);
    }, failed);
  const confirm = () =>
    void run(async (signal) => {
      if (!preview) return;
      setPosting(true);
      try {
        const { actionHash, fields } = preview;
        const result = await api.post(path + "/publish", {
          schema: PublishedMinutes,
          signal,
          body: { actionHash, fields },
        });
        signal.throwIfAborted();
        onPublished(result);
      } catch (err) {
        if (lost(err) || isApiError(err, 409)) failed(err);
        // A lost response can retry the same confirmation, never a new preview.
        throw err;
      } finally {
        setPosting(false);
      }
    });
  return (
    <div className="grid min-w-0 gap-3">
      {error && <p role="alert">{error}</p>}
      {preview ? (
        <PublicationReview
          preview={preview}
          onConfirm={confirm}
          onCancel={() => setPreview(null)}
          busy={busy}
        />
      ) : (
        <>
          <label className="grid min-w-0 gap-1 font-medium text-sm">
            Project channel
            <select
              className={field}
              value={channelId}
              onChange={(e) => setId(e.target.value)}
              disabled={busy}
            >
              <option value="">Choose a channel</option>
              {choices.map((c) => (
                <option key={c.id} value={c.id}>
                  #{c.name}
                </option>
              ))}
            </select>
          </label>
          {!busy && !choices.length && <p>No project channels are available for posting.</p>}
          <fieldset disabled={busy}>
            <legend className="font-medium text-sm">Include</legend>
            {PublicationField.options
              .filter((f) => draft.document[f].length)
              .map((key) => (
                <label key={key} className="flex min-h-11 items-center gap-2">
                  <input
                    className="size-4"
                    type="checkbox"
                    checked={fields.includes(key)}
                    onChange={(e) =>
                      setFields(e.target.checked ? [...fields, key] : fields.filter((f) => f !== key))
                    }
                  />
                  {labels[key]}
                </label>
              ))}
          </fieldset>
          <div className="flex flex-wrap gap-2">
            <Button className={action} variant="outline" onClick={onCancel}>
              Cancel
            </Button>
            <Button className={action} disabled={busy || !channelId || !fields.length} onClick={review}>
              {changed ? "Review changes" : "Review post"}
            </Button>
          </div>
        </>
      )}
    </div>
  );
}
