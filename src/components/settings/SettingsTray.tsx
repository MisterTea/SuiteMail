import type { ReactNode } from "react";
import { ChevronDown } from "lucide-react";

export function SettingsTray({ title, children }: { title: string; children: ReactNode }) {
  return (
    <details className="group rounded-lg border border-border-primary">
      <summary className="flex min-h-12 cursor-pointer list-none items-center justify-between gap-3 rounded-lg px-3 text-sm font-semibold text-text-primary hover:bg-bg-hover [&::-webkit-details-marker]:hidden">
        {title}
        <ChevronDown size={16} className="shrink-0 text-text-tertiary group-open:rotate-180" aria-hidden="true" />
      </summary>
      <div className="border-t border-border-primary px-3 py-2">{children}</div>
    </details>
  );
}
