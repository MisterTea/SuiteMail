import { useState, useRef } from "react";
import { createPortal } from "react-dom";
import { ShieldCheck, ShieldAlert, ShieldX, ShieldQuestion } from "lucide-react";
import type { AuthResult } from "@/services/gmail/authParser";

interface AuthBadgeProps {
  authResults: string | null;
}

function getVerdictColor(result: string): string {
  const lower = result.toLowerCase();
  if (lower === "pass") return "text-success";
  if (lower === "fail" || lower === "hardfail") return "text-danger";
  if (lower === "softfail" || lower === "neutral" || lower === "temperror" || lower === "permerror") {
    return "text-warning";
  }
  return "text-text-tertiary";
}

export function AuthBadge({ authResults }: AuthBadgeProps) {
  const [tooltipPos, setTooltipPos] = useState<{ top: number; left: number } | null>(null);
  const triggerRef = useRef<HTMLSpanElement>(null);

  if (!authResults) return null;

  let parsed: AuthResult;
  try {
    parsed = JSON.parse(authResults) as AuthResult;
  } catch {
    return null;
  }

  const { aggregate, spf, dkim, dmarc } = parsed;

  const iconProps = { size: 14, className: "shrink-0" };

  let icon: React.ReactNode;
  let colorClass: string;
  let label: string;
  let description: string;

  switch (aggregate) {
    case "pass":
      icon = <ShieldCheck {...iconProps} />;
      colorClass = "text-success";
      label = "Authentication passed";
      description = "Sender domain verified (SPF / DKIM / DMARC)";
      break;
    case "warning":
      icon = <ShieldAlert {...iconProps} />;
      colorClass = "text-warning";
      label = "Authentication warning";
      description = "Some sender authentication checks did not pass";
      break;
    case "fail":
      icon = <ShieldX {...iconProps} />;
      colorClass = "text-danger";
      label = "Authentication failed";
      description = "Sender domain could not be verified — possible spoof";
      break;
    default:
      icon = <ShieldQuestion {...iconProps} />;
      colorClass = "text-text-tertiary";
      label = "Authentication unknown";
      description = "No sender authentication results available";
      break;
  }

  const handleMouseEnter = () => {
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const tooltipWidth = 220;
    const clampedLeft = Math.max(
      8,
      Math.min(rect.left, window.innerWidth - tooltipWidth - 8),
    );
    setTooltipPos({
      top: rect.bottom + 6,
      left: clampedLeft,
    });
  };

  const handleMouseLeave = () => {
    setTooltipPos(null);
  };

  const checks = [
    { name: "SPF", result: spf.result },
    { name: "DKIM", result: dkim.result },
    { name: "DMARC", result: dmarc.result },
  ];

  return (
    <span
      ref={triggerRef}
      className={`relative inline-flex items-center ${colorClass}`}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
      aria-label={label}
      role="img"
    >
      {icon}
      {tooltipPos &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            role="tooltip"
            style={{ top: tooltipPos.top, left: tooltipPos.left }}
            className="fixed z-[100] w-[220px] px-2.5 py-2 text-xs rounded-lg bg-bg-tertiary text-text-primary border border-border-secondary shadow-lg pointer-events-none"
          >
            <div className={`font-semibold ${colorClass}`}>{label}</div>
            <div className="text-[11px] text-text-tertiary mt-0.5 leading-snug">
              {description}
            </div>
            <div className="mt-1.5 pt-1.5 border-t border-border-secondary/60 space-y-0.5 text-[11px]">
              {checks.map((check) => (
                <div key={check.name} className="flex items-center justify-between gap-2">
                  <span className="text-text-secondary font-medium">{check.name}</span>
                  <span className={`font-mono uppercase ${getVerdictColor(check.result)}`}>
                    {check.result}
                  </span>
                </div>
              ))}
            </div>
          </div>,
          document.body,
        )}
    </span>
  );
}
