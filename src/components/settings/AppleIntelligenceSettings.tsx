import { useEffect, useState } from "react";
import { App } from "@capacitor/app";
import { Capacitor } from "@capacitor/core";
import { Button } from "@/components/ui/Button";
import { INBOX_SUMMARY_PROMPT } from "@/services/ai/prompts";
import { appleFoundationModels, getAppleModelStatus, type AppleModelStatus } from "@/services/ai/providers/appleProvider";

const sample = JSON.stringify({
  subject: "Orion launch review",
  messages: [
    { from: "Morgan", body: "The launch review has moved from Thursday to Friday at 10 a.m. Please send the updated slides by noon Thursday." },
  ],
});

export function AppleIntelligenceSettings() {
  const [status, setStatus] = useState<AppleModelStatus>();
  const [error, setError] = useState("");
  const [testing, setTesting] = useState(false);
  const [summary, setSummary] = useState<string>();

  useEffect(() => {
    let active = true;
    let revision = 0;
    async function refresh() {
      const request = ++revision;
      const next = await getAppleModelStatus().catch(() => ({ available: false }));
      if (active && request === revision) setStatus(next);
    }

    void refresh();
    const listener = Capacitor.getPlatform() === "ios"
      ? App.addListener("appStateChange", ({ isActive }) => { if (isActive && active) void refresh(); }).catch(() => undefined)
      : undefined;
    return () => {
      active = false;
      void listener?.then(handle => handle?.remove()).catch(() => {});
    };
  }, []);

  async function testModel() {
    setTesting(true);
    setSummary(undefined);
    setError("");
    try {
      const status = await getAppleModelStatus();
      setStatus(status);
      if (!status.available) return;
      setSummary(await appleFoundationModels.complete({
        systemPrompt: INBOX_SUMMARY_PROMPT,
        userContent: sample,
      }));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Apple Intelligence could not finish this request.");
    } finally {
      setTesting(false);
    }
  }

  const ready = status?.readiness === "ready" || status?.available;
  const message = status?.message ?? (ready ? "Apple Intelligence is ready."
    : status ? "Apple Intelligence is unavailable." : "Checking Apple Intelligence availability…");
  return (
    <div className="space-y-3">
      <p className="text-sm text-text-secondary">
        {status?.model ? `Model: ${status.model}. ` : ""}Mail is processed on this device. AI is on by default. You can turn it off for individual mailboxes in Mailbox Settings.
      </p>
      {status?.available && (
        <Button variant="secondary" size="md" disabled={testing} onClick={testModel}>
          {testing ? "Testing…" : "Test Apple Intelligence"}
        </Button>
      )}
      <div aria-live="polite" className="space-y-1 text-sm text-text-secondary">
        <p>{error || message}</p>
        {summary && <p>Sample summary: {summary}</p>}
      </div>
    </div>
  );
}
