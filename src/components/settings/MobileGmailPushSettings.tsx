import { useEffect, useState } from "react";
import { Capacitor } from "@capacitor/core";
import { gmailPushEnabled, setGmailPushEnabled } from "@/services/gmail/mobileGmailPush";

export function MobileGmailPushSettings({ accountId }: { accountId: string }) {
  if (Capacitor.getPlatform() !== "android") return null;
  return <PushMailbox key={accountId} accountId={accountId} />;
}

function PushMailbox({ accountId }: { accountId: string }) {
  const [enabled, setEnabled] = useState<boolean>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let cancelled = false;
    void gmailPushEnabled(accountId).then(value => {
      if (!cancelled) setEnabled(value);
    }, () => {
      if (!cancelled) setError("Could not read push settings.");
    });
    return () => { cancelled = true; };
  }, [accountId]);

  async function change(value: boolean) {
    setSaving(true);
    setError("");
    try {
      await setGmailPushEnabled(accountId, value);
      setEnabled(value);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not change Gmail push settings.");
    } finally {
      setSaving(false);
    }
  }

  const checked = enabled ?? false;
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between">
        <div>
          <span className="text-sm text-text-secondary">Faster Gmail alerts</span>
          <p className="text-xs text-text-tertiary mt-0.5">
            Google sends mailbox changes to SuiteMail’s push relay. The relay uses your Gmail address and device token to wake this phone. SuiteMail downloads mail directly from Gmail.
          </p>
        </div>
        <button
          type="button"
          onClick={() => { void change(!checked); }}
          disabled={enabled === undefined || saving}
          role="switch"
          aria-checked={checked}
          aria-label="Faster Gmail alerts"
          className="inline-flex shrink-0 items-center justify-center ml-4"
        >
          <span aria-hidden="true" className={`w-10 h-5 rounded-full transition-colors relative shrink-0 ${
            checked ? "bg-accent" : "bg-bg-tertiary"
          }`}>
            <span
              className={`absolute top-0.5 left-0.5 w-4 h-4 bg-white rounded-full transition-transform shadow ${
                checked ? "translate-x-5" : ""
              }`}
            />
          </span>
        </button>
      </div>
      {error ? <p role="alert" className="text-sm text-danger">{error}</p> : null}
    </div>
  );
}
