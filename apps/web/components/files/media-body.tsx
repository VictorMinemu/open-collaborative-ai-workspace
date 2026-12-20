"use client";
import { AudioLines, Download, FileVideo } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";

type Props = { name: string; url: string; onDownload: () => void; onExpired?: (() => boolean) | undefined };
function Player({ kind, name, url, onDownload, onExpired }: Props & { kind: "audio" | "video" }) {
  const [failed, setFailed] = useState(false);
  const [seconds, setSeconds] = useState(0);
  const common = {
    controls: true,
    preload: "metadata" as const,
    "aria-label": name,
    src: url,
    crossOrigin: "use-credentials" as const,
    onError: () => {
      if (!onExpired?.()) setFailed(true);
    },
  };
  // Only the protected API range endpoint needs session credentials. Signed objects work cross-origin as native media.
  const playback = {
    ...common,
    crossOrigin: url.includes("/api/v1/files/media/stream?") ? common.crossOrigin : undefined,
  };
  const Icon = kind === "audio" ? AudioLines : FileVideo;
  return (
    <div
      data-testid="media-body"
      data-kind={kind}
      className="flex min-h-0 min-w-0 flex-1 items-center justify-center bg-muted/40 sm:p-4"
    >
      {failed ? (
        <div data-testid="media-unplayable" className="grid justify-items-center gap-3 px-4 text-center">
          <Icon className="size-6 text-muted-foreground" />
          <p className="font-semibold text-sm">This browser can't play this file</p>
          <Button size="sm" className="max-lg:min-h-11" variant="outline" onClick={onDownload}>
            <Download />
            Download
          </Button>
        </div>
      ) : kind === "video" ? (
        <video
          {...playback}
          playsInline
          className="max-h-full w-full max-w-full bg-black sm:w-auto sm:rounded-lg"
        />
      ) : (
        <div className="grid w-full max-w-lg justify-items-center gap-4 p-5 text-center">
          <div className="grid size-14 place-items-center rounded-2xl border bg-card">
            <Icon className="size-7 text-muted-foreground" />
          </div>
          <div className="min-w-0 max-w-full">
            <p className="truncate font-semibold text-sm">{name}</p>
            {seconds ? (
              <p className="text-muted-foreground text-xs tabular-nums">
                {Math.floor(seconds / 60)}:{String(Math.floor(seconds % 60)).padStart(2, "0")}
              </p>
            ) : null}
          </div>
          <audio
            {...playback}
            className="w-full"
            onLoadedMetadata={(e) => {
              const d = e.currentTarget.duration;
              if (Number.isFinite(d)) setSeconds(d);
            }}
          />
        </div>
      )}
    </div>
  );
}
export const VideoBody = (props: Props) => <Player {...props} kind="video" />;
export const AudioBody = (props: Props) => <Player {...props} kind="audio" />;
