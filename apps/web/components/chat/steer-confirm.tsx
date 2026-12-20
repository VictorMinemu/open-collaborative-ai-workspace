"use client";
import { type ReactElement, type RefObject, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { ControlSurface } from "@/components/work-zone/control-surface";
import { rememberSteerConfirm, skipSteerConfirm } from "@/lib/bot-steer";

const title = "Send into the current answer?";
export function SteerConfirmBody({
  steer,
  keep,
  initialFocus,
}: {
  steer: () => void;
  keep: () => void;
  initialFocus?: RefObject<HTMLButtonElement | null>;
}) {
  const [skip, setSkip] = useState(false);
  return (
    <div className="flex flex-col gap-3 text-[13px]">
      <div>
        <p className="font-semibold text-[14px] max-sm:hidden">{title}</p>
        <p className="mt-0.5 text-muted-foreground">The agent reads it at its next step.</p>
      </div>
      <label className="inline-flex items-center gap-2 max-lg:min-h-11">
        <input
          type="checkbox"
          data-testid="steer-confirm-skip"
          checked={skip}
          onChange={(e) => setSkip(e.target.checked)}
          className="size-4 accent-primary"
        />
        Don&apos;t ask again
      </label>
      <div className="flex justify-end gap-2">
        <Button
          type="button"
          data-testid="steer-confirm-keep"
          variant="outline"
          className="max-lg:h-11"
          onClick={keep}
        >
          Keep queued
        </Button>
        <Button
          type="button"
          ref={initialFocus}
          data-testid="steer-confirm-steer"
          className="max-lg:h-11"
          onClick={() => {
            if (skip) rememberSteerConfirm();
            steer();
          }}
        >
          Steer
        </Button>
      </div>
    </div>
  );
}

/** The message is queued before either the keyboard or the row opens this prompt. Closing it keeps that state. */
export function SteerConfirm({
  trigger,
  anchor,
  steer,
  requested,
  close,
  finalFocus,
}: {
  trigger: ReactElement | null;
  anchor?: RefObject<HTMLElement | null>;
  steer: () => void;
  requested?: boolean;
  close?: () => void;
  finalFocus?: () => HTMLElement | null;
}) {
  const [opened, setOpened] = useState(false);
  const focus = useRef<HTMLButtonElement>(null);
  const open = requested ?? opened;
  const keep = () => {
    setOpened(false);
    close?.();
  };
  return (
    <ControlSurface
      title={title}
      trigger={trigger}
      {...(anchor ? { anchor } : {})}
      testId="steer-confirm"
      open={open}
      onOpenChange={(next) => {
        if (!next) keep();
        else if (skipSteerConfirm()) steer();
        else setOpened(true);
      }}
      initialFocus={focus}
      {...(finalFocus ? { finalFocus } : {})}
      className="w-[min(20rem,calc(100vw-1.5rem))] rounded-xl p-3"
      sheetClassName="px-5 pb-3"
    >
      {open ? (
        <SteerConfirmBody
          steer={() => {
            keep();
            steer();
          }}
          keep={keep}
          initialFocus={focus}
        />
      ) : null}
    </ControlSurface>
  );
}
