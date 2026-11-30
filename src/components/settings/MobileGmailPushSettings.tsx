import { useEffect, useState } from "react";
import { Capacitor } from "@capacitor/core";
import { gmailPushEnabled, setGmailPushEnabled } from "@/services/gmail/mobileGmailPush";

interface Mailbox {
  id: string;
  email: string;
}

function PushMailbox({ id, email }: Mailbox) {
  const [enabled, setEnabled] = useState<boolean>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let cancelled = false;
    void gmailPushEnabled(id).then(value => {
      if (!cancelled) setEnabled(value);
    }, () => {
      if (!cancelled) setError("Could not read push settings.");
    });
    return () => { cancelled = true; };
  }, [id]);

  async function change(value: boolean) {
    setSaving(true);
    setError("");
    try {
      await setGmailPushEnabled(id, value);
      setEnabled(value);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not change Gmail push settings.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div>
      <label className="flex min-h-12 items-center gap-3 text-sm text-text-primary">
        <input type="checkbox" checked={enabled ?? false} disabled={enabled === undefined || saving}
          onChange={event => { void change(event.target.checked); }} />
        <span>{email}</span>
      </label>
      {error ? <p role="alert" className="text-sm text-danger">{error}</p> : null}
    </div>
  );
}

export function MobileGmailPushSettings({ accounts }: { accounts: readonly (Mailbox & { isActive: boolean; provider?: string })[] }) {
  if (Capacitor.getPlatform() !== "android") return null;
  const mailboxes = accounts.filter(account => account.isActive && account.provider === "gmail_api");
  if (mailboxes.length === 0) return null;

  return (
    <fieldset className="mb-6 space-y-1" aria-describedby="gmail-push-description">
      <legend className="font-semibold text-text-primary">Faster Gmail alerts</legend>
      <p id="gmail-push-description" className="text-sm text-text-secondary">
        Google sends mailbox changes to SuiteMail’s push relay. The relay uses your Gmail address and device token to wake this phone. SuiteMail downloads mail directly from Gmail.
      </p>
      {mailboxes.map(account => <PushMailbox key={account.id} id={account.id} email={account.email} />)}
    </fieldset>
  );
}
