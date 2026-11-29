import { useEffect, useState } from "react";
import { Button } from "@/components/ui/Button";
import { INBOX_SUMMARY_PROMPT } from "@/services/ai/prompts";
import { appleFoundationModels, getAppleModelStatus } from "@/services/ai/providers/appleProvider";

const sample = JSON.stringify({
  subject: "Orion launch review",
  messages: [
    { from: "Morgan", body: "The launch review has moved from Thursday to Friday at 10 a.m. Please send the updated slides by noon Thursday." },
  ],
});

export function AppleIntelligenceSettings() {
  const [model, setModel] = useState<string>();
  const [message, setMessage] = useState("Checking Apple Intelligence availability…");
  const [testing, setTesting] = useState(false);
  const [summary, setSummary] = useState<string>();

  useEffect(() => {
    let active = true;
    getAppleModelStatus().then((status) => {
      if (!active) return;
      setModel(status.model);
      setMessage(status.available ? "" : status.message ?? "Apple Intelligence is unavailable.");
    }).catch(() => {
      if (active) setMessage("Apple Intelligence is unavailable.");
    });
    return () => { active = false; };
  }, []);

  async function testModel() {
    setTesting(true);
    setSummary(undefined);
    setMessage("");
    try {
      const status = await getAppleModelStatus();
      setModel(status.model);
      if (!status.available) {
        setMessage(status.message ?? "Apple Intelligence is unavailable.");
        return;
      }
      setSummary(await appleFoundationModels.complete({
        systemPrompt: INBOX_SUMMARY_PROMPT,
        userContent: sample,
      }));
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Apple Intelligence could not finish this request.");
    } finally {
      setTesting(false);
    }
  }

  return (
    <div className="space-y-3">
      <p className="text-sm text-text-secondary">
        {model ? `Model: ${model}. ` : ""}Mail is processed on this device. AI is on by default. You can turn it off for individual mailboxes in Mailbox Settings.
      </p>
      <Button variant="secondary" size="md" disabled={testing} onClick={testModel}>
        {testing ? "Testing…" : "Test Apple Intelligence"}
      </Button>
      <div aria-live="polite" className="space-y-1 text-sm text-text-secondary">
        {message && <p>{message}</p>}
        {summary && <p>Sample summary: {summary}</p>}
      </div>
    </div>
  );
}
