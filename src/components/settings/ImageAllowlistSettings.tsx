import { useEffect, useState } from "react";
import type { Account } from "@/stores/accountStore";
import {
  addImageAllowlistChangeListener,
  addToAllowlist,
  getAllowlistForAccount,
  removeFromAllowlist,
  type AllowlistEntry,
} from "@/services/db/imageAllowlist";
import { Button } from "../ui/Button";

interface ImageAllowlistSettingsProps {
  accountId?: string | null;
  accounts?: Account[];
  activeAccountId?: string | null;
  hideHeading?: boolean;
  hideAddForm?: boolean;
}

export function ImageAllowlistSettings({ accountId, accounts = [], activeAccountId = null, hideHeading = false, hideAddForm = false }: ImageAllowlistSettingsProps) {
  const mailAccounts = accounts.filter((account) => account.provider !== "caldav");
  const [selectedAccountId, setSelectedAccountId] = useState<string | null>(null);
  const resolvedAccountId = accountId ?? mailAccounts.find(({ id }) => id === (selectedAccountId ?? activeAccountId))?.id ?? mailAccounts[0]?.id ?? null;
  if (!resolvedAccountId) return null;

  return (
    <div className="space-y-2 text-sm">
      {!hideHeading && <h4 className="font-medium text-text-primary">Trusted image senders</h4>}
      {!accountId && mailAccounts.length > 0 && (
        <label className="flex flex-wrap items-center gap-2 text-text-secondary">
          Mailbox
          <select
            value={resolvedAccountId}
            onChange={(event) => setSelectedAccountId(event.target.value)}
            className="max-w-full rounded-md border border-border-primary bg-bg-tertiary p-2"
          >
            {mailAccounts.map(({ id, email }) => <option key={id} value={id}>{email}</option>)}
          </select>
        </label>
      )}
      <TrustedSenders key={resolvedAccountId} accountId={resolvedAccountId} hideAddForm={hideAddForm} />
    </div>
  );
}

export function AddTrustedSenderForm({ accountId }: { accountId: string }) {
  const [email, setEmail] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  async function handleAdd(address: string) {
    setSaving(true);
    setError("");
    try {
      await addToAllowlist(accountId, address);
      setEmail("");
    } catch {
      setError("Couldn’t update trusted image senders.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-2 text-sm">
      <form
        className="flex flex-wrap gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (!saving && email.trim()) void handleAdd(email);
        }}
      >
        <input
          type="email"
          required
          aria-label="Trusted sender email address"
          placeholder="name@example.com"
          value={email}
          onChange={(event) => setEmail(event.target.value)}
          className="min-w-0 flex-1 rounded-md border border-border-primary bg-bg-tertiary p-2"
        />
        <Button type="submit" disabled={saving || !email.trim()}>Add sender</Button>
      </form>
      {error && <p role="alert" className="text-danger">{error}</p>}
    </div>
  );
}

function TrustedSenders({ accountId, hideAddForm = false }: { accountId: string; hideAddForm?: boolean }) {
  const [entries, setEntries] = useState<AllowlistEntry[] | null>(null);
  const [search, setSearch] = useState("");
  const [email, setEmail] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const prefix = search.trim().toLowerCase();
  const matches = prefix
    ? entries?.filter(({ sender_address }) => sender_address.toLowerCase().startsWith(prefix))
    : undefined;

  useEffect(() => {
    let request = 0;
    const refresh = async () => {
      const id = ++request;
      try {
        const senders = await getAllowlistForAccount(accountId);
        if (id === request) setEntries(senders);
      } catch {
        if (id === request) setError("Couldn’t load trusted image senders.");
      }
    };
    const unsubscribe = addImageAllowlistChangeListener((change) => {
      if (change.accountId === accountId) void refresh();
    });
    void refresh();
    return () => {
      request++;
      unsubscribe();
    };
  }, [accountId]);

  async function updateSender(address: string, allow: boolean) {
    setSaving(true);
    setError("");
    try {
      if (allow) {
        await addToAllowlist(accountId, address);
        setEmail("");
      } else {
        await removeFromAllowlist(accountId, address);
      }
    } catch {
      setError("Couldn’t update trusted image senders.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <input
        type="search"
        aria-label="Search trusted image senders"
        placeholder="Search by email prefix"
        value={search}
        onChange={(event) => setSearch(event.target.value)}
        autoCapitalize="none"
        spellCheck={false}
        className="w-full rounded-md border border-border-primary bg-bg-tertiary p-2"
      />
      {!prefix && entries?.length === 0 && (
        <p className="text-xs text-text-tertiary">No trusted image senders.</p>
      )}
      {matches?.length === 0 && (
        <p role="status" className="text-xs text-text-tertiary">No matching trusted image senders.</p>
      )}
      {matches && matches.length > 0 && (
        <ul className="space-y-1">
          {matches.map(({ id, sender_address: address }) => (
            <li key={id} className="flex items-center justify-between gap-2">
              <span className="min-w-0 break-all text-text-secondary">{address}</span>
              <Button
                type="button"
                disabled={saving}
                aria-label={`Remove ${address}`}
                onClick={() => void updateSender(address, false)}
              >
                Remove
              </Button>
            </li>
          ))}
        </ul>
      )}
      {!hideAddForm && (
        <form
          className="flex flex-wrap gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (!saving && email.trim()) void updateSender(email, true);
          }}
        >
          <input
            type="email"
            required
            aria-label="Trusted sender email address"
            placeholder="name@example.com"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            className="min-w-0 flex-1 rounded-md border border-border-primary bg-bg-tertiary p-2"
          />
          <Button type="submit" disabled={saving || !email.trim()}>Add sender</Button>
        </form>
      )}
      {error && <p role="alert" className="text-danger">{error}</p>}
    </>
  );
}
