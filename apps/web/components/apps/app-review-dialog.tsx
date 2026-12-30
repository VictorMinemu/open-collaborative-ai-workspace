"use client";

import { type AppDetail, AUTOMATION_LIMITS, type Automation } from "@ocw/contracts";
import Link from "next/link";
import { useState } from "react";
import { toast } from "sonner";
import { NEW_REVIEW, ReviewFields, reviewOf } from "@/components/automations/review-fields";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { FormField } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { usePersonalAgents } from "@/lib/agent-queries";
import {
  automationErrorText,
  browserTimeZone,
  useAutomations,
  useSaveAutomation,
} from "@/lib/automation-queries";
import { wallTimeText } from "@/lib/clock";
import { useProjects } from "@/lib/workzone-queries";

export const reviewHref = (a: Pick<Automation, "id">) => `/bots/automations?edit=${encodeURIComponent(a.id)}`;

/** The person's own review of this app, when they keep one. */
export const useAppReview = (appId: string) =>
  useAutomations("mine").data?.automations.find((a) => a.appReview?.appId === appId) ?? null;

/** Creates the nightly review of one app (ADR-0186). Saving it is the person's permission to investigate, once. */
export function ReviewAppDialog({ detail, close }: { detail: AppDetail; close: () => void }) {
  const { app, collections } = detail;
  const agents = usePersonalAgents();
  const projects = useProjects();
  const save = useSaveAutomation();
  const [collection, setCollection] = useState(collections[0]?.key ?? "");
  const [picked, setPicked] = useState("");
  const [at, setAt] = useState("02:00");
  const [notes, setNotes] = useState("");
  const [value, setValue] = useState(NEW_REVIEW);
  const [problem, setProblem] = useState<string | null>(null);

  const agent = agents.data?.bots[0];
  const usable = (projects.data ?? []).filter(
    (p) => p.available && !p.teamProjectHidden && p.kind !== "scratch",
  );
  const projectId = picked || (usable.length === 1 ? (usable[0]?.id ?? "") : "");
  const project = usable.find((p) => p.id === projectId);
  const loading = agents.isPending || projects.isPending;
  const missing =
    loading || agents.isError || projects.isError
      ? null
      : !agent
        ? {
            text: "Create your personal agent first. It keeps the review and writes to you.",
            href: "/agent",
            go: "Open My agent",
          }
        : usable.length === 0
          ? {
              text: "Add a project first, so there is somewhere to look for the cause.",
              href: "/work-zone",
              go: "Open Work Zone",
            }
          : collections.length === 0
            ? { text: "This app does not keep any entries yet.", href: null, go: "" }
            : null;

  const submit = async () => {
    const review = reviewOf(value);
    const [hour, minute] = at.split(":").map(Number);
    if (typeof review === "string") return setProblem(review);
    if (!project) return setProblem("Pick a project");
    if (hour === undefined || minute === undefined || Number.isNaN(hour + minute))
      return setProblem("Enter a time");
    if (!agent) return;
    setProblem(null);
    try {
      await save.mutateAsync({
        body: {
          name: `Review of ${app.name}`.slice(0, 120),
          agentId: agent.id,
          instructions: notes.trim(),
          trigger: {
            kind: "schedule",
            schedule: { kind: "cron", cron: `${minute} ${hour} * * *`, timeZone: browserTimeZone() },
          },
          target: { kind: "dm" },
          // More than the night's: the owner may also run it by hand.
          maxRunsPerDay: AUTOMATION_LIMITS.maxRunsPerDayDefault,
          appReview: { appId: app.id, collection, projectId: project.id, ...review },
        },
      });
      toast.success(
        `“${app.name}” is reviewed every night. ${agent.name} tells you at ${wallTimeText(review.tellAt)}.`,
      );
      close();
    } catch (err) {
      setProblem(automationErrorText(err, { bot: agent.name, conversation: "your DM" }));
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && !save.isPending && close()}>
      <DialogContent data-testid="app-review-dialog">
        <form
          className="contents"
          onSubmit={(e) => {
            e.preventDefault();
            if (!save.isPending) void submit();
          }}
        >
          <DialogHeader>
            <DialogTitle>Review it every night</DialogTitle>
            <DialogDescription>
              It reads what is new, looks for the cause in your project without changing anything, and leaves
              you a short list to start or discard.
            </DialogDescription>
          </DialogHeader>
          <DialogBody className="grid content-start gap-4">
            {missing ? (
              <p className="rounded-lg border border-dashed px-3 py-2.5 text-sm">{missing.text}</p>
            ) : (
              <>
                {collections.length > 1 ? (
                  <FormField id="app-review-collection" label="What to review">
                    <Select
                      value={collection}
                      items={Object.fromEntries(collections.map((c) => [c.key, c.label]))}
                      onValueChange={(v) => v && setCollection(v)}
                    >
                      <SelectTrigger id="app-review-collection" className="max-md:h-11" />
                      <SelectContent>
                        {collections.map((c) => (
                          <SelectItem key={c.key} value={c.key} className="max-md:min-h-11">
                            {c.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </FormField>
                ) : null}
                <FormField
                  id="app-review-project"
                  label="Project to look in"
                  hint={
                    project
                      ? `It runs on ${project.deviceName}. If that is off, it goes on when it is back.`
                      : undefined
                  }
                >
                  <Select
                    value={projectId}
                    items={Object.fromEntries(usable.map((p) => [p.id, `${p.name} · ${p.deviceName}`]))}
                    disabled={loading}
                    onValueChange={(v) => v && setPicked(v)}
                  >
                    <SelectTrigger
                      id="app-review-project"
                      data-testid="app-review-project"
                      placeholder="Pick a project"
                      className="max-md:h-11"
                    />
                    <SelectContent>
                      {usable.map((p) => (
                        <SelectItem key={p.id} value={p.id} className="max-md:min-h-11">
                          {p.name} · {p.deviceName}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </FormField>
                <FormField id="app-review-at" label="Look at it at">
                  <Input
                    id="app-review-at"
                    type="time"
                    data-testid="app-review-at"
                    className="max-md:h-11"
                    value={at}
                    onChange={(e) => setAt(e.target.value)}
                  />
                </FormField>
                <ReviewFields value={value} onChange={setValue} />
                <FormField id="app-review-notes" label="What matters most (optional)">
                  <Textarea
                    id="app-review-notes"
                    rows={2}
                    maxLength={2000}
                    placeholder="Bugs that stop people from working come first."
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                  />
                </FormField>
              </>
            )}
            {problem ? (
              <p role="alert" data-testid="app-review-problem" className="text-destructive text-sm">
                {problem}
              </p>
            ) : null}
          </DialogBody>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              disabled={save.isPending}
              onClick={close}
            >
              Cancel
            </Button>
            {missing ? (
              missing.href ? (
                <Link href={missing.href} className={buttonVariants({ className: "min-h-11" })}>
                  {missing.go}
                </Link>
              ) : null
            ) : (
              <Button
                type="submit"
                className="min-h-11"
                data-testid="app-review-save"
                disabled={loading || save.isPending}
              >
                {save.isPending ? <Spinner /> : null}
                Turn it on
              </Button>
            )}
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
