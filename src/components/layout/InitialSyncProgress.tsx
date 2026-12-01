import { useId } from "react";
import type { SyncProgress } from "@/services/gmail/sync";

function SyncBar({ label, detail, percent, paused }: {
  label: string;
  detail: string;
  percent?: number;
  paused?: boolean;
}) {
  const labelId = useId();
  const detailId = useId();
  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap justify-between gap-x-3 gap-y-0.5 text-xs">
        <span id={labelId} className="font-medium text-text-primary">{label}</span>
        <span id={detailId} className="text-text-secondary tabular-nums">{detail}</span>
      </div>
      <div
        role="progressbar"
        aria-labelledby={labelId}
        aria-describedby={detailId}
        aria-valuenow={percent}
        aria-valuetext={percent === undefined ? undefined : detail}
        className="h-1.5 overflow-hidden rounded-full bg-accent/15"
      >
        <div
          className={`h-full rounded-full bg-accent ${percent === undefined && !paused
            ? "motion-safe:animate-pulse [.reduce-motion_&]:animate-none"
            : "motion-safe:transition-[width] [.reduce-motion_&]:transition-none"}`}
          style={{ width: percent === undefined ? "35%" : `${percent}%` }}
        />
      </div>
    </div>
  );
}

export function InitialSyncProgress({ email, progress, paused }: {
  email: string;
  progress?: SyncProgress | null;
  paused?: boolean;
}) {
  const headingId = useId();
  const phase = progress?.phase;
  const current = progress?.current ?? 0;
  const total = progress?.total ?? 0;
  const importing = phase === "messages" || phase === "threads";
  const organizing = phase === "organizing";
  const finishing = phase === "done";
  const prepared = importing || organizing || finishing || (phase === "labels" && total > 0 && current >= total);
  const unit = phase === "threads" ? "conversation" : "message";
  const setupDetail = prepared ? "Complete"
    : phase === "recent" && current > 0 ? `${current.toLocaleString()} recent ${current === 1 ? "message" : "messages"} synced`
    : phase === "recent" ? "Checking for recent mail…"
    : phase === "labels" ? "Loading folders and labels…"
    : progress === undefined ? "Waiting to sync…" : "Connecting…";
  const importDetail = finishing ? "Complete"
    : organizing ? "Organizing conversations…"
    : importing && total > 0 ? `${current.toLocaleString()} of about ${total.toLocaleString()} ${total === 1 ? unit : `${unit}s`}`
    : importing && current > 0 ? `${current.toLocaleString()} ${current === 1 ? unit : `${unit}s`} synced`
    : prepared ? "Getting mail…" : "Waiting";
  const importPercent = finishing ? 100
    : importing && total > 0 ? Math.min(100, Math.floor(current / total * 100))
    : prepared ? undefined : 0;

  return (
    <section aria-labelledby={headingId} className="mx-3 my-4 rounded-xl border border-border-secondary bg-bg-secondary p-4 sm:mx-4">
      <h2 id={headingId} className="text-sm font-semibold text-text-primary">Syncing your mailbox</h2>
      <p className="mt-0.5 break-all text-xs text-text-secondary">{email}</p>
      <p className="mt-2 text-xs text-text-secondary">{paused ? "Waiting to continue syncing." : "Mail will appear as it’s ready."}</p>
      <div className="mt-4 space-y-3">
        <SyncBar label="Preparing mailbox" detail={setupDetail} percent={prepared ? 100 : undefined} paused={paused} />
        <SyncBar label="Importing mail" detail={importDetail} percent={importPercent} paused={paused} />
      </div>
    </section>
  );
}
